// @vitest-environment jsdom
/**
 * A review named by its chip (issue #3496), through the chat a person uses (OrchestratorChat with its real composer, the
 * bridge stubbed): the model tagged with `@` and the level picked beside it reach `subagents.fork`, and the chip itself
 * is not part of what the model is asked. A model on an agent Mousse cannot hold read-only (`childPolicy:
 * 'isolated_only'`) says so and starts isolated at once, never refused for read-only.
 *
 * What the box holds from the click on: the review slow to start, more typed meanwhile, its answer lost, refused.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetComposerReviewTargetsForTest } from '../../src/renderer/lib/composerReview'
import { stripReviewChips } from '../../src/renderer/lib/composerReviewChips'
import { resetReviewTargetsForTest } from '../../src/renderer/lib/modelReviewTargets'
import type { SubagentForkRequest, SubagentForkResult } from '../../src/shared/subagents'
import { model, snapshot } from '../providerSnapshotFixture'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const OPUS_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode']
const SNAPSHOTS = [
  snapshot({
    instanceId: 'claude',
    models: { entries: [model('claude-opus-5-5', { label: 'Claude Opus 5.5', capabilities: { efforts: OPUS_LEVELS, defaultEffort: 'high', images: true } })], source: 'live' }
  }),
  snapshot({
    instanceId: 'opencode',
    driver: 'opencode',
    displayName: 'OpenCode',
    caps: { childPolicy: 'isolated_only' },
    models: { entries: [model('kimi-k3', { label: 'Kimi K3' })], source: 'live' }
  })
]
vi.mock('../../src/renderer/lib/providerSnapshots', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/renderer/lib/providerSnapshots')>()),
  useProviderSnapshots: () => ({ snapshots: SNAPSHOTS })
}))

let root: Root
let host: HTMLElement
let forks: SubagentForkRequest[]
/** What the service answers each request, in order; started at once when nothing is set. */
let answers: Array<() => Promise<SubagentForkResult>>

const STARTED: SubagentForkResult = {
  started: true,
  delegationId: 'direct-fork:1',
  childThreadId: 'child-1',
  childRunId: 'run-9',
  title: 'Claude Opus 5.5 review',
  forkedFrom: { origin: 'direct', sourceThreadId: 'thread-a', sourceRunOrdinal: 1, headEntryId: 'a-1', instanceId: 'claude', model: 'claude-opus-5-5', effort: 'max', readOnly: true, forkedAt: '2026-12-20T00:00:00Z' }
}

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
    orchestrator: section({ isTurnActive: async () => false }),
    skills: section({ list: () => Promise.resolve({ skills: [] }) }),
    queue: section({ list: async () => [] }),
    subagents: section({
      fork: async (request: SubagentForkRequest) => {
        forks.push(request)
        return answers.shift()?.() ?? STARTED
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

async function settle(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

const composer = () => host.querySelector<HTMLTextAreaElement>('.composer-input')!

async function type(text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer(), text)
    composer().setSelectionRange(text.length, text.length)
    composer().dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { composer().dispatchEvent(new KeyboardEvent('keyup', { bubbles: true })) })
}
async function press(key: string): Promise<void> {
  await act(async () => { composer().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
}

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  localStorage.clear()
  resetComposerReviewTargetsForTest()
  resetReviewTargetsForTest()
  forks = []
  answers = []
  const now = new Date().toISOString()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  // A thread with one finished turn, so it offers reviews.
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, threadActivity: {}, stopRequests: {},
    turnStates: { 'thread-a': { threadId: 'thread-a', phase: 'completed', turnId: 'run-1', updatedAt: now } } as never,
    activeThreadId: 'thread-a',
    composerDrafts: {},
    threads: [{ id: 'thread-a', name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0 }] as never,
    messages: [
      { id: 'u-1', role: 'user', content: 'Add a cache for user lookups', timestamp: now, turnId: 'run-1' },
      { id: 'a-1', role: 'assistant', content: 'Done: the cache key is the user id.', timestamp: now, turnId: 'run-1' }
    ] as never
  })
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

describe('a review named by its chip', () => {
  it('starts on the model tagged, at the level picked beside it, asked the words around the chip without it', async () => {
    stubBridge()
    const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
    await act(async () => root.render(createElement(OrchestratorChat)))
    await settle()
    await type('hey @opus')
    await press('Enter')
    await settle()
    await type(`${composer().value}check the cache key`)
    await act(async () => host.querySelector<HTMLButtonElement>('.composer-review-effort')!.click())
    await act(async () => [...document.querySelectorAll<HTMLElement>('.review-effort-menu [role="option"]')].find((row) => row.textContent === 'Max')!.click())
    await press('Enter')
    await settle()
    expect(forks).toHaveLength(1)
    expect(forks[0]).toMatchObject({ threadId: 'thread-a', instanceId: 'claude', model: 'claude-opus-5-5', effort: 'max', prompt: 'hey check the cache key', readOnly: true })
    expect(composer().value).toBe('')
    expect(host.querySelector('.composer-review')).toBeNull()
  })

  it('on an agent that cannot be held read-only, says it reviews isolated and starts that way on the first Enter', async () => {
    stubBridge()
    const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
    await act(async () => root.render(createElement(OrchestratorChat)))
    await settle()
    await type('@kimi')
    await press('Enter')
    await settle()
    expect(host.querySelector('.composer-review-note')?.textContent).toBe('Isolated review')
    await type(`${composer().value}look at the cache`)
    await press('Enter')
    await settle()
    expect(forks).toHaveLength(1)
    expect(forks[0]).toMatchObject({ instanceId: 'opencode', model: 'kimi-k3', prompt: 'look at the cache', readOnly: false })
  })
})

describe('the box while a review starts', () => {
  const askOpus = async () => {
    stubBridge()
    const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
    await act(async () => root.render(createElement(OrchestratorChat)))
    await settle()
    await type('ask opus to check the cache key')
    await press('Tab')
    await settle()
    await press('Enter')
    await settle()
  }

  it('is empty from the click on, and what is typed before the review started stays', async () => {
    let start!: (result: SubagentForkResult) => void
    answers = [() => new Promise((resolve) => { start = resolve })]
    await askOpus()
    expect(forks).toHaveLength(1)
    expect(composer().value).toBe('')
    await type('and now the tests')
    await act(async () => start(STARTED))
    await settle()
    expect(composer().value).toBe('and now the tests')
    expect(host.querySelector('.composer-review')).toBeNull()
  })

  it('gets the question back, with its model and ahead of what was typed since, when the review is refused', async () => {
    let refuse!: (result: SubagentForkResult) => void
    answers = [() => new Promise((resolve) => { refuse = resolve })]
    await askOpus()
    await type('and now the tests')
    await act(async () => refuse({ started: false, code: 'instance_unavailable', message: 'Claude is signed out.' }))
    await settle()
    expect(stripReviewChips(composer().value)).toBe('check the cache key\n\nand now the tests')
    expect(host.querySelector('.composer-review')?.textContent).toContain('Claude Opus 5.5')
    expect(host.querySelector('.composer-review [role="alert"]')?.textContent).toContain('Claude is signed out.')
  })

  it('stays empty when the answer got lost but the review had started: the same request, asked again, finds it', async () => {
    answers = [() => Promise.reject(new Error('Request timeout: subagents.fork'))]
    await askOpus()
    expect(forks).toHaveLength(2)
    expect(forks[1]).toEqual(forks[0])
    expect(composer().value).toBe('')
    expect(host.querySelector('.composer-review')).toBeNull()
  })
})

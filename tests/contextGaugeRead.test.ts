/**
 * The context gauge of a thread with no session reads only what it measures, in the read worker (`readGaugeData`).
 * Its figures must equal what the same thread gives once loaded whole.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { GAUGE_TOKEN_LOOKBACK, ThreadDbEngine } from '../src/mms/data/threadDb/threadDbEngine'
import { computeContextUsage } from '../src/mms/orchestrator/contextUsage'
import type { ChatMessage, ThreadContextState } from '../src/shared/types'
import { createOrchestrator } from './run/testOrchestrator'

vi.setConfig({ testTimeout: 60_000 })

let home: string
const previous = { home: process.env.MOUSSE_HOME }

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-gauge-read-')))
  process.env.MOUSSE_HOME = home
})

afterEach(() => {
  try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* left for the OS */ }
  if (previous.home === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previous.home
})

const at = '2026-01-01T00:00:00.000Z'

function chat(id: string, role: 'user' | 'assistant', content: string, tokensUsed?: number): ChatMessage {
  return { id, role, content, timestamp: at, ...(tokensUsed !== undefined ? { responseMetadata: { tokensUsed } } : {}) } as ChatMessage
}

/** A started thread with `messages` and optional `contextState`, written and closed. */
function seed(messages: ChatMessage[], contextState?: ThreadContextState): string {
  const writer = new ThreadDataStore(new ProjectManager())
  const thread = writer.createThread('Gauge', undefined, undefined, { started: true })
  writer.mutateThreadData(thread.id, () => ({ messages, ...(contextState ? { contextState } : {}) }))
  writer.closeThreadStorage()
  return thread.id
}

/** The gauge measured without a session, then with the thread loaded whole. */
async function measuredAndLoaded(id: string): Promise<[unknown, unknown]> {
  const store = new ThreadDataStore(new ProjectManager())
  const orch = createOrchestrator(home, store)
  try {
    const measured = await orch.getContextUsage({ draftInput: 'draft', mode: 'agent' }, id)
    expect(orch.hasSession(id)).toBe(false)
    orch.getOrCreateSession(id)
    const loaded = await orch.getContextUsage({ draftInput: 'draft', mode: 'agent' }, id)
    return [measured, loaded]
  } finally {
    store.closeThreadStorage()
  }
}

describe('the context gauge of a thread with no session', () => {
  it('does not load the transcript when there is no stored contextState', async () => {
    const store = new ThreadDataStore(new ProjectManager())
    try {
      const thread = store.createThread('Transcript only')
      store.mutateThreadData(thread.id, () => ({ messages: [chat('u1', 'user', 'earlier request '.repeat(500))] }))
      store.forgetThreadData(thread.id)
      const orch = createOrchestrator(home, store)
      const warm = vi.spyOn(store, 'warmThread')
      expect(await orch.getContextUsage('', thread.id)).toMatchObject({ used: 0 })
      expect(warm).not.toHaveBeenCalled()
    } finally {
      store.closeThreadStorage()
    }
  })

  it('matches the loaded session identically when contextState matches the latest headEntryId', async () => {
    const messages = [chat('u1', 'user', 'hello'), chat('a1', 'assistant', 'world', 420)]
    const contextState: ThreadContextState = {
      measurement: {
        kind: 'reported',
        provider: 'anthropic',
        selectedModel: 'claude-sonnet-4-6',
        modelName: 'claude-sonnet-4-6',
        input: 1_200,
        cacheRead: 8_000,
        cacheWrite: 500,
        contextWindow: 200_000,
        headEntryId: 'a1'
      },
      cache: {
        kind: 'expiry',
        instanceId: 'claude-code',
        modelKey: 'anthropic:claude-sonnet-4-6',
        lastRequestAt: Date.now() - 10_000,
        ttlMs: 300_000,
        headEntryId: 'a1'
      }
    }
    const id = seed(messages, contextState)
    const [measured, loaded] = await measuredAndLoaded(id)
    expect(measured).toEqual(loaded)
  })

  it('matches the loaded session when a /clear divider invalidates the prior headEntryId', async () => {
    const messages: ChatMessage[] = [
      chat('u1', 'user', 'hello'),
      chat('a1', 'assistant', 'world', 420),
      { id: 'c1', role: 'assistant', kind: 'context_cleared', content: 'Context cleared', timestamp: at }
    ]
    const contextState: ThreadContextState = {
      measurement: {
        kind: 'reported',
        provider: 'anthropic',
        selectedModel: 'claude-sonnet-4-6',
        modelName: 'claude-sonnet-4-6',
        input: 1_200,
        cacheRead: 8_000,
        cacheWrite: 500,
        contextWindow: 200_000,
        headEntryId: 'a1'
      }
    }
    const id = seed(messages, contextState)
    const [measured, loaded] = await measuredAndLoaded(id)
    expect(measured).toEqual(loaded)
    expect((measured as { source: string }).source).toBe('estimated')
  })

  it('looks for the newest message with a token count only among the newest messages', async () => {
    const reported = [chat('a0', 'assistant', 'counted', 1_234)]
    const unreported = Array.from({ length: GAUGE_TOKEN_LOOKBACK + 50 }, (_, i) => chat(`m${i}`, i % 2 ? 'assistant' : 'user', `message ${i}`))
    const state: ThreadContextState = { measurement: { kind: 'unknown' } }
    const old = seed([...reported, ...unreported], state)
    const recent = seed([...unreported, ...reported, chat('late', 'assistant', 'late', 99), ...unreported.slice(0, 10)], state)
    const store = new ThreadDataStore(new ProjectManager())
    try {
      expect((await store.readGaugeData(old))!.messages).toEqual([])
      expect((await store.readGaugeData(recent))!.messages.map((message) => message.id)).toEqual(['late'])
    } finally {
      store.closeThreadStorage()
    }
  })

  it('the read worker resolves headEntryId without scanning the full transcript', () => {
    const messages = [
      ...Array.from({ length: 100 }, (_, i) => chat(`m${i}`, i % 2 ? 'assistant' : 'user', `message ${i}`)),
      chat('a-last', 'assistant', 'done', 55),
      { id: 't-tail', role: 'system', kind: 'tool_call', content: '', timestamp: at } as ChatMessage
    ]
    const id = seed(messages, { measurement: { kind: 'unknown' } })
    const store = new ThreadDataStore(new ProjectManager())
    const dir = store.getThreadDir(id)
    const engine = new ThreadDbEngine({ idleCloseMs: 0, checkpointOnClose: false })
    try {
      const gauge = engine.gauge(dir)
      expect(gauge.headEntryId).toBe('a-last')
      expect(gauge.latest).toContain('a-last')
    } finally {
      engine.closeEverything()
      store.closeThreadStorage()
    }
  })

  it('computes authoritative measured breakdown and empty unknown breakdown cleanly', () => {
    const measured = computeContextUsage({
      draftInput: 'hello world',
      contextLimit: 200_000,
      modelName: 'm',
      measurement: { input: 5_000, cacheRead: 1_000, cacheWrite: 500 }
    })
    expect(measured.source).toBe('measured')
    expect(measured.request).toEqual({ cached: 1_000, uncached: 5_500 })
    expect(measured.used).toBeGreaterThan(6_500)

    const unknown = computeContextUsage({
      draftInput: '',
      contextLimit: 200_000,
      modelName: 'm',
      measurement: null
    })
    expect(unknown.source).toBe('estimated')
    expect(unknown.used).toBe(0)
    expect(unknown.categories).toEqual([])
  })
})

/**
 * The agent cursor for a thread's agent in an in-app tab: the attached session reports where the
 * agent is about to act before the input is sent, for its window to draw over the tab, and sends
 * nothing of it to the page. A takeover while the cursor glides sends nothing at all.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { ElectronAttachedBrowserBackend } from '../src/main/browser/automation/backend'
import { TrustedGuestRegistry } from '../src/main/browser/automation/registry'
import { createLoopbackAttachedPolicy } from '../src/main/browser/automation/policy'
import type { BrowserJournalPort } from '../src/mms/browser/ports'
import { type BrowserAgentCursor } from '../src/shared/browser/agentCursor'
import type { BrowserObservation, BrowserSessionRecord, BrowserWorkerRequest } from '../src/shared/browser/types'
import { createFakeGuestPair } from './fixtures/agent-platform/electron-attached-browser/fakeGuest'

const profileId = 'prof_cursor'
const uiTabId = 'uitab_cursor'
const threadId = 'thread_cursor'

const req = (method: BrowserWorkerRequest['method'], params: Record<string, unknown>): BrowserWorkerRequest => ({ version: 1, id: 'id_' + randomUUID(), profileId, method, params })
const journal = (): BrowserJournalPort => ({ append() {} })

describe('the agent cursor over an in-app tab', () => {
  function setup() {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = createFakeGuestPair({ profileId })
    registry.registerGuest({ guest: pair.guest, owner: pair.owner, profileId, profileEpoch: 'epoch_1', uiTabId, thread: { kind: 'thread', threadId } })
    const backend = new ElectronAttachedBrowserBackend({ registry, policy: createLoopbackAttachedPolicy(), journal: journal() })
    const cursors: Array<{ uiTabId: string; cursor: BrowserAgentCursor; pageResult: string }> = []
    backend.onAgentCursor((event) => cursors.push({ ...event, pageResult: pair.page.result }))
    return { pair, backend, cursors }
  }
  const open = async (backend: ElectronAttachedBrowserBackend) => {
    const opened = await backend.call(req('session.open', { uiTabId, threadId }))
    expect(opened.ok, JSON.stringify(opened.error)).toBe(true)
    return opened.result as { session: BrowserSessionRecord; observation: BrowserObservation }
  }

  it('a takeover while the cursor glides sends nothing to the page', async () => {
    const { pair, backend, cursors } = setup()
    const opened = await open(backend)
    const save = opened.observation.elements.find((element) => element.name === 'Save')!
    const pending = backend.call(req('act', { requestId: 'held', sessionId: opened.session.id, tabId: opened.observation.tabId, generation: opened.session.generation,
      observationId: opened.observation.observationId, controlLeaseId: opened.session.controlLeaseId, action: { type: 'click', target: { kind: 'ref', ref: save.ref } } }))
    await expect.poll(() => cursors.length).toBe(1)
    const takeover = await backend.call(req('control.take', { sessionId: opened.session.id, owner: 'human' }))
    expect(takeover.ok).toBe(true)
    const result = await pending
    expect(result.ok).toBe(false)
    expect(pair.page.result).toBe('idle')
    await backend.shutdown()
  })
})

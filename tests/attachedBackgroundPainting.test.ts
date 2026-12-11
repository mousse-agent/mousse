/**
 * A hidden in-app tab an agent drives or pictures keeps painting: background throttling is off only while something
 * holds the page (counted per page), a bot's tab holds it and keeps emulated focus for its whole turn, and a screenshot
 * asks the page for a fresh frame first.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
vi.mock('electron', () => ({ session: {}, BrowserWindow: {} }))
import { holdBackgroundPainting, wrapElectronWebContents } from '../src/main/browser/automation/electronGuest'
import { ElectronAttachedBrowserBackend } from '../src/main/browser/automation/backend'
import { TrustedGuestRegistry } from '../src/main/browser/automation/registry'
import { createLoopbackAttachedPolicy } from '../src/main/browser/automation/policy'
import { botBrowserPartition } from '../src/shared/browser/botTabs'
import type { BrowserObservation, BrowserSessionRecord, BrowserWorkerRequest } from '../src/shared/browser/types'
import { createFakeGuestPair } from './fixtures/agent-platform/electron-attached-browser/fakeGuest'

describe('holding a page painting', () => {
  const contents = () => {
    const calls: boolean[] = []
    return { calls, page: { isDestroyed: () => false, setBackgroundThrottling: (on: boolean) => { calls.push(on) } } }
  }

  it('turns throttling off at the first hold and back on only when the last is released, once each', () => {
    const { calls, page } = contents()
    const first = holdBackgroundPainting(page as never)
    const second = holdBackgroundPainting(page as never)
    expect(calls).toEqual([false])
    first()
    first()
    expect(calls).toEqual([false])
    second()
    expect(calls).toEqual([false, true])
  })

  it('is what the Electron guest handle offers, with a paint nudge', () => {
    const { calls, page } = contents()
    const invalidate = vi.fn()
    const handle = wrapElectronWebContents({ ...page, id: 7, invalidate, debugger: {} } as never)
    const release = handle.holdBackgroundPainting!()
    handle.invalidate!()
    release()
    expect(calls).toEqual([false, true])
    expect(invalidate).toHaveBeenCalledTimes(1)
  })
})

const profileId = '55555555-5555-4555-8555-555555555555'
const HOME = '66666666-6666-4666-8666-666666666666'

/** One in-app tab (a bot's, in its own partition, or a thread's) under an attached backend, with what its page was told. */
function tab(kind: 'bot' | 'thread') {
  const botPartition = kind === 'bot' ? botBrowserPartition(profileId, HOME)! : undefined
  const pair = createFakeGuestPair({ profileId, ...(botPartition ? { partition: botPartition } : {}) })
  const events: string[] = []
  const guest = pair.guest as unknown as Record<string, unknown>
  let holds = 0
  guest.holdBackgroundPainting = () => {
    holds++
    events.push(`hold:${holds}`)
    let released = false
    return () => { if (released) return; released = true; holds--; events.push(`release:${holds}`) }
  }
  guest.invalidate = () => events.push('invalidate')
  const send = pair.debugger.sendCommand.bind(pair.debugger)
  pair.debugger.sendCommand = async (method, params, sessionId) => {
    if (method === 'Emulation.setFocusEmulationEnabled') events.push(`focus:${(params as { enabled: boolean }).enabled}`)
    if (method === 'Page.captureScreenshot') events.push('capture')
    const result = await send(method, params, sessionId)
    if (method === 'Page.navigate') setTimeout(() => pair.debugger.emitEvent('Page.lifecycleEvent', { name: 'load' }), 5)
    return result
  }
  const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
  registry.registerGuest({ guest: pair.guest, owner: pair.owner, profileId, profileEpoch: 'epoch_1', uiTabId: 'uitab_a',
    thread: { kind: 'thread', threadId: HOME }, ...(botPartition ? { botPartition } : {}) })
  const backend = new ElectronAttachedBrowserBackend({
    registry, policy: createLoopbackAttachedPolicy(), journal: { append: () => {} },
    artifacts: { write: async () => ({ artifactId: 'art_1' }) } as never
  })
  const call = async (method: BrowserWorkerRequest['method'], params: Record<string, unknown>) => {
    const response = await backend.call({ version: 1, id: 'id_' + randomUUID(), profileId, method, params })
    expect(response.ok, JSON.stringify(response.error)).toBe(true)
    return response.result
  }
  const open = async () => (await call('session.open', { uiTabId: 'uitab_a', threadId: HOME }) as { session: BrowserSessionRecord }).session
  const fill = async (session: BrowserSessionRecord) => {
    const observation = await call('observe', { sessionId: session.id }) as BrowserObservation
    const name = observation.elements.find((element) => element.name === 'Name')!
    return call('act', {
      requestId: 'req_' + randomUUID(), sessionId: session.id, tabId: observation.tabId, generation: observation.generation,
      observationId: observation.observationId, controlLeaseId: session.controlLeaseId,
      action: { type: 'fill', target: { kind: 'ref', ref: name.ref }, text: 'Ada' }
    })
  }
  return { events, holds: () => holds, call, open, fill, backend }
}

describe("a bot's turn in a hidden tab", () => {
  it('holds the page painting with emulated focus from its first step until its session closes, across typing', async () => {
    const t = tab('bot')
    const session = await t.open()
    expect(t.events.slice(0, 2)).toEqual(['hold:1', 'focus:true'])
    await t.fill(session)
    // Typing never turns the emulated focus off mid-turn, and the turn's hold stays while each step's comes and goes.
    expect(t.events).not.toContain('focus:false')
    expect(t.holds()).toBe(1)
    await t.call('session.close', { sessionId: session.id })
    expect(t.holds()).toBe(0)
  })

  it("is a bot's only: a thread agent's tab paints out of sight just while a step runs, and its focus ends with the typing", async () => {
    const t = tab('thread')
    const session = await t.open()
    expect(t.holds()).toBe(0)
    await t.fill(session)
    expect(t.events).toContain('hold:1')
    expect(t.events).toContain('focus:true')
    expect(t.events).toContain('focus:false')
    expect(t.holds()).toBe(0)
    await t.call('session.close', { sessionId: session.id })
  })
})

describe('a screenshot of a hidden tab', () => {
  it('holds the page painting and asks it for a fresh frame before it is taken', async () => {
    const t = tab('thread')
    const session = await t.open()
    t.events.length = 0
    const observation = await t.call('observe', { sessionId: session.id, includeScreenshot: true }) as BrowserObservation
    expect(observation.screenshot?.artifactId).toBe('art_1')
    expect(t.events).toEqual(['hold:1', 'invalidate', 'capture', 'release:0'])
  })
})

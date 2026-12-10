/**
 * A person's view of an in-app tab from another computer or a phone (`frame.next`, `human.input`), on the window's own
 * session rules: a view sees only the thread's own tabs the agent drives, its stop ends a waiting poll, a press on a
 * picture from before a resize is refused, and the person's keys and file picker leave the tab as they found it.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { BrowserHumanInputResult, BrowserObservation, BrowserSessionRecord, BrowserWorkerRequest, BrowserWorkerResponse } from '../src/shared/browser/types'
import { ElectronAttachedBrowserBackend, type AttachedWindowTabs } from '../src/main/browser/automation/backend'
import { TrustedGuestRegistry } from '../src/main/browser/automation/registry'
import { createLoopbackAttachedPolicy } from '../src/main/browser/automation/policy'
import { ElectronDebuggerTransport } from '../src/main/browser/automation/debuggerTransport'
import { HumanInputDriver } from '../src/browser-worker/session/humanInput'
import type { CdpTransport } from '../src/browser-worker/cdp/transport'
import type { GuestDebuggerHandle } from '../src/main/browser/automation/guestHandle'
import { createFakeGuestPair } from './fixtures/agent-platform/electron-attached-browser/fakeGuest'

const profileId = 'prof_attached'
const threadId = 'thread_1'

function harness(intercept?: (method: string) => void) {
  const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
  const owners = new Map<string, string | null>()
  const pairs = new Map<string, ReturnType<typeof createFakeGuestPair>>()
  const add = (uiTabId: string, owner: string | null) => {
    const pair = createFakeGuestPair({ profileId })
    registry.registerGuest({ guest: pair.guest, owner: pair.owner, profileId, profileEpoch: 'epoch_1', uiTabId, thread: { kind: 'thread', threadId: owner ?? threadId } })
    owners.set(uiTabId, owner)
    pairs.set(uiTabId, pair)
    return pair
  }
  const tabs: AttachedWindowTabs = {
    visible: (thread, ownOnly) => [...owners].filter(([, owner]) => owner === thread || (!ownOnly && owner === null)).map(([id]) => id),
    claim: (uiTabId, thread) => { registry.reassignThread(uiTabId, thread) },
    closable: () => false,
    personBusyElsewhere: () => false,
    open: async () => { throw new Error('no new tabs here') },
    close: () => {},
    reanchor: () => {},
    anyUserActive: () => false
  }
  const backend = new ElectronAttachedBrowserBackend({ registry, policy: createLoopbackAttachedPolicy(), journal: { append() {} }, tabs, interceptCommand: (method) => intercept?.(method) })
  const call = (method: BrowserWorkerRequest['method'], params: Record<string, unknown>): Promise<BrowserWorkerResponse> =>
    backend.call({ version: 1, id: 'id_' + randomUUID(), profileId, method, params })
  const open = async (uiTabId: string) => {
    const opened = await call('session.open', { uiTabId, threadId })
    expect(opened.ok, JSON.stringify(opened.error)).toBe(true)
    return opened.result as { session: BrowserSessionRecord; observation: BrowserObservation }
  }
  const next = (sessionId: string, extra: Record<string, unknown> = {}) => call('frame.next', { sessionId, watchKey: 'watch_1', maxWidth: 800, maxFps: 15, afterFrame: 0, afterState: 0, waitMs: 0, ...extra })
  return { backend, call, open, next, add, pairs }
}

describe('what a view elsewhere may see of an in-app tab', () => {
  it('sees the thread\'s own tab the agent drives, never a tab kept in every thread, though the agent works in it', async () => {
    const { call, open, next, add } = harness()
    add('uitab_own', threadId)
    add('uitab_shared', null)
    const own = await open('uitab_own')
    expect((await next(own.session.id)).ok).toBe(true)
    const shared = await open('uitab_shared')
    // The agent's own use of the shared tab goes on.
    expect((await call('observe', { sessionId: shared.session.id })).ok).toBe(true)
    // A view elsewhere is refused it: the anchor tab, by name, and the person's hold and input on it.
    expect((await next(shared.session.id)).error?.code).toBe('policy_denied')
    expect((await next(shared.session.id, { tabId: shared.observation.tabId })).error?.code).toBe('policy_denied')
    expect((await call('frame', { sessionId: shared.session.id })).error?.code).toBe('policy_denied')
    expect((await call('control.take', { sessionId: shared.session.id, owner: 'human', tabId: shared.observation.tabId })).error?.code).toBe('policy_denied')
  })

  it('never reaches a tab the session only listed: watching it would hold its debugger from the agent that claims it', async () => {
    const { call, open, next, add, pairs } = harness()
    add('uitab_own', threadId)
    add('uitab_other', threadId)
    const own = await open('uitab_own')
    const listed = await call('tabs.list', { sessionId: own.session.id })
    const other = (listed.result as { tabs: Array<{ id: string; title: string }> }).tabs.find((tab) => tab.id !== own.observation.tabId)!
    expect((await next(own.session.id, { tabId: other.id })).error?.code).toBe('stale_ref')
    expect(pairs.get('uitab_other')!.debugger.isAttached()).toBe(false)
  })
})

describe('a view\'s watch and input', () => {
  it('a stop ends a poll still waiting for the hidden window', async () => {
    const { call, open, next, add } = harness()
    const pair = add('uitab_own', threadId)
    ;(pair.guest as unknown as { windowVisible: () => boolean }).windowVisible = () => false
    const { session } = await open('uitab_own')
    const started = Date.now()
    const waiting = next(session.id, { waitMs: 20_000 })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await call('frame.stop', { sessionId: session.id, watchKey: 'watch_1' })).ok).toBe(true)
    const answer = await waiting
    expect(Date.now() - started).toBeLessThan(2_000)
    expect((answer.result as { paused?: string }).paused).toBeTruthy()
  })

  it('refuses a press on a picture taken before the tab was resized; the same press on a current picture goes', async () => {
    const { call, open, next, add, pairs } = harness()
    add('uitab_own', threadId)
    const { session, observation } = await open('uitab_own')
    expect((await next(session.id)).ok).toBe(true)
    const taken = (await call('control.take', { sessionId: session.id, owner: 'human', tabId: observation.tabId })).result as { controlLeaseId: string }
    const press = (sizeSeq: number) => call('human.input', { sessionId: session.id, controlLeaseId: taken.controlLeaseId, tabId: observation.tabId,
      inputs: [{ input: { kind: 'click', x: 20, y: 20 }, spot: { documentId: observation.documentId, scrollX: 0, scrollY: 0, sizeSeq } }] })
    pairs.get('uitab_own')!.debugger.emitEvent('Page.frameResized', {})
    const stale = (await press(0)).result as { results: BrowserHumanInputResult[] }
    expect(stale.results[0]).toMatchObject({ applied: false, code: 'page_changed' })
    const current = (await press(1)).result as { results: BrowserHumanInputResult[] }
    expect(current.results[0]!.applied).toBe(true)
  })

  it('a poll stopped while a new poll of the same watch began never ends the new one', async () => {
    const { call, open, next, add } = harness()
    const pair = add('uitab_own', threadId)
    let visible = false
    ;(pair.guest as unknown as { windowVisible: () => boolean }).windowVisible = () => visible
    const sent: string[] = []
    const send = pair.debugger.sendCommand.bind(pair.debugger)
    pair.debugger.sendCommand = async (method, params, sessionId) => { sent.push(method); return send(method, params, sessionId) }
    const { session } = await open('uitab_own')
    const stopped = next(session.id, { waitMs: 20_000 })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await call('frame.stop', { sessionId: session.id, watchKey: 'watch_1' })
    visible = true
    await next(session.id, { waitMs: 0 })
    const before = sent.length
    await stopped
    // The stopped poll unwinds after the new one began: the new watch's screencast goes on.
    expect(sent.slice(before)).not.toContain('Page.stopScreencast')
  })

  it('a screencast picture that arrives after a resize places nothing until a picture taken after it', async () => {
    const { open, next, add } = harness()
    const pair = add('uitab_own', threadId)
    const { session } = await open('uitab_own')
    await next(session.id)
    pair.debugger.emitEvent('Page.frameResized', {})
    // Painted before the resize, delivered after it.
    pair.debugger.emitEvent('Page.screencastFrame', { data: 'AAAA', sessionId: 1, metadata: {} })
    const update = (await next(session.id, { waitMs: 300 })).result as { picture?: { spot?: { sizeSeq?: number } } }
    if (update.picture?.spot) expect(update.picture.spot.sizeSeq).toBe(-1)
    expect(update.picture?.spot?.sizeSeq).not.toBe(1)
  })

  it('a file picker switch back that Chromium did not confirm is tried again when the person next leaves', async () => {
    const switches: boolean[] = []
    let refuseOff = true
    const { call, open, add } = harness()
    const pair = add('uitab_own', threadId)
    const send = pair.debugger.sendCommand.bind(pair.debugger)
    pair.debugger.sendCommand = async (method, params, sessionId) => {
      if (method === 'Page.setInterceptFileChooserDialog') {
        const enabled = (params as { enabled: boolean }).enabled
        switches.push(enabled)
        if (!enabled && refuseOff) { refuseOff = false; throw new Error('no answer') }
      }
      return send(method, params, sessionId)
    }
    const { session, observation } = await open('uitab_own')
    const take = async (chooser: boolean) => ((await call('control.take', { sessionId: session.id, owner: 'human', tabId: observation.tabId, ...(chooser ? { chooser: true } : {}) })).result as { controlLeaseId: string }).controlLeaseId
    expect((await call('control.release', { sessionId: session.id, controlLeaseId: await take(true) })).ok).toBe(true)
    expect((await call('control.release', { sessionId: session.id, controlLeaseId: await take(false) })).ok).toBe(true)
    expect(switches).toEqual([true, false, false])
  })

  it('a single key press takes the tab\'s keyboard focus, as typing does', async () => {
    const { call, open, add } = harness()
    const pair = add('uitab_own', threadId)
    const { session, observation } = await open('uitab_own')
    const taken = (await call('control.take', { sessionId: session.id, owner: 'human', tabId: observation.tabId })).result as { controlLeaseId: string }
    const sent = await call('human.input', { sessionId: session.id, controlLeaseId: taken.controlLeaseId, tabId: observation.tabId, input: { kind: 'key', key: 'Enter' } })
    expect(sent.ok, JSON.stringify(sent.error)).toBe(true)
    expect((pair.guest as unknown as { keyboardFocusCalls: number }).keyboardFocusCalls).toBeGreaterThan(0)
  })

  it('a focus emulation that could not be turned off fails the input and detaches, never leaving it on', async () => {
    let emulation = 0
    const { call, open, add, pairs } = harness((method) => {
      if (method === 'Emulation.setFocusEmulationEnabled' && ++emulation === 2) throw new Error('no answer')
    })
    add('uitab_own', threadId)
    const { session, observation } = await open('uitab_own')
    const taken = (await call('control.take', { sessionId: session.id, owner: 'human', tabId: observation.tabId })).result as { controlLeaseId: string }
    const sent = await call('human.input', { sessionId: session.id, controlLeaseId: taken.controlLeaseId, tabId: observation.tabId, input: { kind: 'type', text: 'hi' } })
    expect(sent.ok).toBe(false)
    expect(pairs.get('uitab_own')!.debugger.isAttached()).toBe(false)
  })

  it('a file picker switch Chromium did not confirm fails the hold, and is tried again on the next take', async () => {
    let refuse = true
    const switches: string[] = []
    const { call, open, add } = harness((method) => {
      if (method !== 'Page.setInterceptFileChooserDialog') return
      switches.push(method)
      if (refuse) { refuse = false; throw new Error('no answer') }
    })
    add('uitab_own', threadId)
    const { session, observation } = await open('uitab_own')
    expect((await call('control.take', { sessionId: session.id, owner: 'human', tabId: observation.tabId, chooser: true })).ok).toBe(false)
    expect((await call('control.take', { sessionId: session.id, owner: 'human', tabId: observation.tabId, chooser: true })).ok).toBe(true)
    expect(switches).toHaveLength(2)
  })
})

describe('the parts underneath', () => {
  it('a bounded command answers at its deadline though Chromium never answers it, and keeps the debugger attached', async () => {
    let attached = false
    const stub: GuestDebuggerHandle = {
      attach: () => { attached = true }, detach: () => { attached = false }, isAttached: () => attached,
      sendCommand: () => new Promise(() => {}), on: () => {}, off: () => {}
    }
    const transport = new ElectronDebuggerTransport(stub)
    transport.attach()
    const started = Date.now()
    await expect(transport.sendBounded('Page.captureScreenshot', {}, { timeoutMs: 50 })).rejects.toMatchObject({ code: 'timeout' })
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(attached).toBe(true)
  })

  function driverWith(cdp: CdpTransport, navigate: () => Promise<never>) {
    const navigated: unknown[] = []
    const driver = new HumanInputDriver({ cdp: () => cdp, sizeSeq: () => 0, readsHits: () => true, navigate, navigated: (_tab, navigation) => { navigated.push(navigation) } })
    return { driver, navigated }
  }

  it('a file picker read for a page that has since gone is never offered', async () => {
    let answerTree!: (value: unknown) => void
    const cdp: CdpTransport = { connected: true, send: async <T>(method: string) => (method === 'Page.getFrameTree' ? new Promise<T>((resolve) => { answerTree = resolve as (value: unknown) => void }) : {} as T), on: () => {}, off: () => {} }
    const { driver } = driverWith(cdp, () => new Promise(() => {}))
    driver.chooserOpened('tab', { mode: 'selectSingle', backendNodeId: 7 }, () => true)
    driver.committed('tab')
    answerTree({ frameTree: { frame: { id: 'f', url: 'https://example.test/' } } })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(driver.chooser('tab')).toBeUndefined()
  })

  it('a navigation a page\'s dialog cut in on never sets the tab\'s address', async () => {
    const cdp: CdpTransport = { connected: true, send: async <T>() => ({} as T), on: () => {}, off: () => {} }
    // The navigation answers only after the page asked (leave this page?): it reports the address it was asked for.
    let answer!: (navigation: never) => void
    const { driver, navigated } = driverWith(cdp, () => new Promise((resolve) => { answer = resolve }))
    const tab = { cdpSessionId: 'tab', page: 'doc_1', frameId: 'f', url: 'https://example.test/' }
    const result = driver.one(tab, { kind: 'navigate', url: 'https://other.test/' }, undefined)
    await new Promise((resolve) => setTimeout(resolve, 10))
    driver.pageDialog('tab', { type: 'beforeunload', message: '' })
    answer({ state: 'loading', url: 'https://other.test/' } as never)
    expect(await result).toEqual({ applied: true })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(navigated).toEqual([])
  })
})

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import electron from 'electron'
import { build } from 'esbuild'
import type { BrowserActionResult, BrowserObservation, BrowserSessionRecord, BrowserWorkerRequest } from '../src/shared/browser/types'
import { ElectronAttachedBrowserBackend } from '../src/main/browser/automation/backend'
import { TrustedGuestRegistry } from '../src/main/browser/automation/registry'
import { createFailClosedAttachedPolicy, createLoopbackAttachedPolicy } from '../src/main/browser/automation/policy'
import { profileBrowserPartition } from '../src/main/browser/browserPolicy'
import { createFilesystemArtifactPort } from '../src/mms/browser/defaultPorts'
import type { BrowserJournalPort } from '../src/mms/browser/ports'
import { createFakeGuestPair } from './fixtures/agent-platform/electron-attached-browser/fakeGuest'
import { makeAttachedTempRoot, removeOwnedTempRoot } from './fixtures/agent-platform/electron-attached-browser/ownedTemp'

const profileId = 'prof_attached'
const uiTabId = 'uitab_1'
const threadId = 'thread_1'
const profileEpoch = 'epoch_1'
const ownedRoots: string[] = []

function req(method: BrowserWorkerRequest['method'], params: Record<string, unknown>, id = 'id_' + randomUUID()): BrowserWorkerRequest {
  return { version: 1, id, profileId, method, params }
}

function memoryJournal(): BrowserJournalPort & { records: unknown[] } {
  const records: unknown[] = []
  return { records, append(record) { records.push(record) } }
}

function registerPair(registry: TrustedGuestRegistry, extra?: { unbound?: boolean; partition?: string; epoch?: string; binding?: boolean }) {
  const pair = createFakeGuestPair({ profileId, partition: extra?.partition })
  registry.registerGuest({
    guest: pair.guest,
    owner: pair.owner,
    profileId,
    profileEpoch: extra?.epoch ?? profileEpoch,
    uiTabId,
    thread: extra?.unbound ? { kind: 'unbound' } : { kind: 'thread', threadId }
  })
  return pair
}

async function openSession(backend: ElectronAttachedBrowserBackend) {
  const opened = await backend.call(req('session.open', { uiTabId, threadId }))
  expect(opened.ok, JSON.stringify(opened.error)).toBe(true)
  return opened.result as { session: BrowserSessionRecord; observation: BrowserObservation }
}

afterEach(() => {
  while (ownedRoots.length) {
    const root = ownedRoots.pop()
    if (root) removeOwnedTempRoot(root)
  }
})

describe('ElectronAttachedBrowserBackend fake-port races', () => {
  it('reuses its own debugger session on repeated opens and respects human takeover', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    registerPair(registry)
    const backend = new ElectronAttachedBrowserBackend({ registry, policy: createLoopbackAttachedPolicy(), journal: memoryJournal() })
    const [first, again] = await Promise.all([openSession(backend), openSession(backend)])
    expect(again.session.id).toBe(first.session.id)
    expect(again.observation.elements.length).toBeGreaterThan(0)
    const takeover = await backend.call(req('control.take', { sessionId: first.session.id, owner: 'human' }))
    expect(takeover.ok).toBe(true)
    const denied = await backend.call(req('session.open', { uiTabId, threadId }))
    expect(denied.error?.code).toBe('human_controlled')
    await backend.shutdown()
  })

  it('does not treat a renderer webContentsId as ownership', async () => {
    const registry = new TrustedGuestRegistry({
      ownerBinding: () => true
    })
    const backend = new ElectronAttachedBrowserBackend({
      registry,
      policy: createLoopbackAttachedPolicy(),
      journal: memoryJournal()
    })
    const opened = await backend.call(req('session.open', { webContentsId: 99, uiTabId: 'missing_tab', threadId }))
    expect(opened.ok).toBe(false)
    expect(opened.error?.code).toMatch(/session_closed|invalid_action/)
  })

  it('does not let a second window replace a trusted ui tab id or rebind a pinned thread', () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    registerPair(registry)
    const other = createFakeGuestPair({ profileId })
    expect(() => registry.registerGuest({
      guest: other.guest,
      owner: other.owner,
      profileId,
      profileEpoch,
      uiTabId,
      thread: { kind: 'thread', threadId: 'thread_2' }
    })).toThrow(/another window/)
    expect(() => registry.assignThread(uiTabId, 'thread_2')).toThrow(/already bound/)
    expect(registry.descriptorOf(uiTabId).thread).toEqual({ kind: 'thread', threadId })
  })

  // An incognito chat's tab browses in its chat's own in-memory session (issue #3164), checked as a bot's partition is.
  it("registers a tab in an incognito chat's own session, and refuses another profile's or a guest in another session", async () => {
    const { incognitoBrowserPartition } = await import('../src/shared/browser/remoteTabs')
    const partition = incognitoBrowserPartition(profileId, 'thread_inc.0123456789abcdef')
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const incognito = createFakeGuestPair({ profileId, partition })
    expect(registry.registerGuest({ guest: incognito.guest, owner: incognito.owner, profileId, profileEpoch, uiTabId, thread: { kind: 'thread', threadId }, incognitoPartition: partition }).uiTabId).toBe(uiTabId)
    const other = createFakeGuestPair({ profileId, partition })
    expect(() => registry.registerGuest({ guest: other.guest, owner: other.owner, profileId, profileEpoch, uiTabId: 'uitab_2', thread: { kind: 'thread', threadId }, incognitoPartition: incognitoBrowserPartition('prof_other', 'thread_inc.0123456789abcdef') })).toThrow(/partition/)
    const saved = createFakeGuestPair({ profileId })
    expect(() => registry.registerGuest({ guest: saved.guest, owner: saved.owner, profileId, profileEpoch, uiTabId: 'uitab_3', thread: { kind: 'thread', threadId }, incognitoPartition: partition })).toThrow(/partition/)
  })

  it('fails closed on host, partition, epoch, owner-binding, and unbound-tab mismatches', async () => {
    const owner = createFakeGuestPair({ profileId })
    const registry = new TrustedGuestRegistry({
      ownerBinding: () => false
    })
    expect(() => registry.registerGuest({
      guest: owner.guest,
      owner: createFakeGuestPair({ profileId }).owner,
      profileId,
      profileEpoch,
      uiTabId,
      thread: { kind: 'thread', threadId }
    })).toThrow(/hostWebContents|trusted owner/)

    const matching = createFakeGuestPair({ profileId, partition: 'persist:wrong' })
    const okRegistry = new TrustedGuestRegistry({ ownerBinding: () => true })
    expect(() => okRegistry.registerGuest({
      guest: matching.guest,
      owner: matching.owner,
      profileId,
      profileEpoch,
      uiTabId,
      thread: { kind: 'thread', threadId }
    })).toThrow(/partition/)

    const bound = new TrustedGuestRegistry({ ownerBinding: () => false })
    const pair = createFakeGuestPair({ profileId })
    bound.registerGuest({
      guest: pair.guest,
      owner: pair.owner,
      profileId,
      profileEpoch,
      uiTabId,
      thread: { kind: 'thread', threadId }
    })
    const backend = new ElectronAttachedBrowserBackend({
      registry: bound,
      policy: createLoopbackAttachedPolicy(),
      journal: memoryJournal()
    })
    const denied = await backend.call(req('session.open', { uiTabId, threadId }))
    expect(denied.ok).toBe(false)
    expect(denied.error?.code).toBe('policy_denied')

    const unboundReg = new TrustedGuestRegistry({ ownerBinding: () => true })
    const unbound = createFakeGuestPair({ profileId })
    unboundReg.registerGuest({
      guest: unbound.guest,
      owner: unbound.owner,
      profileId,
      profileEpoch,
      uiTabId: 'uitab_unbound',
      thread: { kind: 'unbound' }
    })
    const unboundBackend = new ElectronAttachedBrowserBackend({
      registry: unboundReg,
      policy: createLoopbackAttachedPolicy(),
      journal: memoryJournal()
    })
    const unboundOpen = await unboundBackend.call(req('session.open', { uiTabId: 'uitab_unbound', threadId }))
    expect(unboundOpen.ok).toBe(false)
    expect(unboundOpen.error?.code).toBe('policy_denied')
    unboundReg.assignThread('uitab_unbound', threadId)
    const assigned = await unboundBackend.call(req('session.open', { uiTabId: 'uitab_unbound', threadId }))
    expect(assigned.ok, JSON.stringify(assigned.error)).toBe(true)
  })

  it('does not navigate on attach unless a URL is explicitly requested', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    const backend = new ElectronAttachedBrowserBackend({
      registry,
      policy: createLoopbackAttachedPolicy(),
      journal: memoryJournal()
    })
    const opened = await openSession(backend)
    expect(pair.page.url).toContain('page.html')
    expect(opened.observation.url).toContain('page.html')
    expect(opened.session.backend).toBe('electron-attached')
  })

  it('returns unsupported for tabs.new/close without the window’s tabs, and fail-closed policy by default', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    registerPair(registry)
    const closedPolicy = new ElectronAttachedBrowserBackend({
      registry,
      policy: createFailClosedAttachedPolicy(),
      journal: memoryJournal()
    })
    const denied = await closedPolicy.call(req('session.open', { uiTabId, threadId }))
    expect(denied.ok).toBe(false)
    expect(denied.error?.code).toBe('policy_denied')

    const backend = new ElectronAttachedBrowserBackend({
      registry,
      policy: createLoopbackAttachedPolicy(),
      journal: memoryJournal()
    })
    const opened = await openSession(backend)
    const created = await backend.call(req('tabs.new', { sessionId: opened.session.id }))
    expect(created.ok).toBe(false)
    expect(created.error?.code).toBe('unsupported')
    const closed = await backend.call(req('tabs.close', { sessionId: opened.session.id, tabId: opened.observation.tabId }))
    expect(closed.ok).toBe(false)
    expect(closed.error?.code).toBe('unsupported')
  })

  it('omits screenshots when no artifact writer is injected', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    registerPair(registry)
    const backend = new ElectronAttachedBrowserBackend({
      registry,
      policy: createLoopbackAttachedPolicy(),
      journal: memoryJournal()
    })
    const opened = await openSession(backend)
    const observed = await backend.call(req('observe', { sessionId: opened.session.id, includeScreenshot: true }))
    expect(observed.ok).toBe(true)
    const observation = observed.result as BrowserObservation
    expect(observation.screenshot).toBeUndefined()
    expect(observation.warnings).toContain('screenshot-unavailable')
    expect(JSON.stringify(observation)).not.toContain('data:image')
    expect(backend.capabilities().capabilities.screenshots).toBe(false)
  })

  it('fills and clicks through a fake existing tab without destroying it on close', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    const backend = new ElectronAttachedBrowserBackend({
      registry,
      policy: createLoopbackAttachedPolicy(),
      journal: memoryJournal()
    })
    const opened = await openSession(backend)
    const name = opened.observation.elements.find((el) => el.name === 'Name')
    expect(name).toBeTruthy()
    const filled = await backend.call(req('act', {
      requestId: 'fill',
      sessionId: opened.session.id,
      tabId: opened.observation.tabId,
      generation: opened.session.generation,
      observationId: opened.observation.observationId,
      controlLeaseId: opened.session.controlLeaseId,
      action: { type: 'fill', target: { kind: 'ref', ref: name!.ref }, text: 'Ada' }
    }))
    expect(filled.ok, JSON.stringify(filled.error)).toBe(true)
    expect(pair.page.nameValue).toBe('Ada')
    // Typed a key at a time: each of its three characters once.
    expect(pair.debugger.insertedTextCount).toBe(3)
    // The guest's focus is made sure of before every key event: select-all's two, then down, character and up per letter.
    expect(pair.guest.keyboardFocusCalls).toBe(2 + 3 * 'Ada'.length)
    expect(pair.guest.keyboardReleaseRestores).toEqual([true])
    expect(pair.debugger.focusEmulated).toBe(false)
    const after = (filled.result as BrowserActionResult).observation!
    const save = after.elements.find((el) => el.name === 'Save')!
    const clicked = await backend.call(req('act', {
      requestId: 'save',
      sessionId: opened.session.id,
      tabId: after.tabId,
      generation: after.generation,
      observationId: after.observationId,
      controlLeaseId: opened.session.controlLeaseId,
      action: { type: 'click', target: { kind: 'ref', ref: save.ref } }
    }))
    expect(clicked.ok).toBe(true)
    expect(pair.page.result).toContain('saved:Ada')
    const closed = await backend.call(req('session.close', { sessionId: opened.session.id }))
    expect(closed.ok).toBe(true)
    expect(pair.guest.isDestroyed()).toBe(false)
    expect(pair.page.url).toContain('page.html')
  })

  it('restores real page focus after a held keyboard action is cancelled by human takeover', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    let entered!: () => void, release!: () => void
    const held = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    const backend = new ElectronAttachedBrowserBackend({ registry, policy: createLoopbackAttachedPolicy(), journal: memoryJournal(),
      interceptCommand: async (method, params) => {
        if (method === 'Input.insertText' || (method === 'Input.dispatchKeyEvent' && params?.type === 'char')) { entered(); await gate }
      } })
    const opened = await openSession(backend)
    const action = backend.call(req('act', {
      requestId: 'cancel-keyboard', sessionId: opened.session.id, tabId: opened.observation.tabId,
      generation: opened.session.generation, observationId: opened.observation.observationId,
      controlLeaseId: opened.session.controlLeaseId,
      action: { type: 'fill', target: { kind: 'ref', ref: opened.observation.elements.find((el) => el.name === 'Name')!.ref }, text: 'Never inserted' }
    }))
    await held
    expect(pair.debugger.focusEmulated).toBe(true)
    const takeover = await backend.call(req('control.take', { sessionId: opened.session.id, owner: 'human' }))
    expect(takeover.ok).toBe(true)
    release()
    await action
    expect(pair.debugger.focusEmulated).toBe(false)
    expect(pair.debugger.insertedTextCount).toBe(0)
    expect(pair.guest.keyboardReleaseRestores).toEqual([false])
    expect(pair.page.nameValue).not.toBe('Never inserted')
    await backend.shutdown()
    expect(pair.guest.isDestroyed()).toBe(false)
  })

  it('fences a held action on takeover and requires fresh refs after human edit', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    const backend = new ElectronAttachedBrowserBackend({
      registry,
      policy: createLoopbackAttachedPolicy(),
      journal: memoryJournal(),
      interceptCommand: async (method) => {
        const held = pair.debugger.hold.get(method)
        if (held) await held.promise
      }
    })
    const opened = await openSession(backend)
    const save = opened.observation.elements.find((el) => el.name === 'Save')!
    const release = pair.debugger.holdMethod('DOM.getContentQuads')
    const held = backend.call(req('act', {
      requestId: 'held',
      sessionId: opened.session.id,
      tabId: opened.observation.tabId,
      generation: opened.session.generation,
      observationId: opened.observation.observationId,
      controlLeaseId: opened.session.controlLeaseId,
      action: { type: 'click', target: { kind: 'ref', ref: save.ref } }
    }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(backend.getActiveCount()).toBe(1)
    const takeover = await backend.call(req('control.take', { sessionId: opened.session.id, owner: 'human' }))
    expect(takeover.ok).toBe(true)
    release()
    const heldResult = await held
    expect(heldResult.ok).toBe(false)
    expect(heldResult.error?.code).toMatch(/cancelled|human_controlled/)
    expect(pair.page.result).toBe('idle')
    const stale = await backend.call(req('act', {
      requestId: 'stale',
      sessionId: opened.session.id,
      tabId: opened.observation.tabId,
      generation: opened.session.generation,
      observationId: opened.observation.observationId,
      controlLeaseId: opened.session.controlLeaseId,
      action: { type: 'click', target: { kind: 'ref', ref: save.ref } }
    }))
    expect(stale.ok).toBe(false)
    const lease = (takeover.result as { controlLeaseId: string }).controlLeaseId
    const released = await backend.call(req('control.release', { sessionId: opened.session.id, controlLeaseId: lease }))
    expect(released.ok).toBe(true)
    const staleAfterRelease = await backend.call(req('act', {
      requestId: 'stale2',
      sessionId: opened.session.id,
      tabId: opened.observation.tabId,
      generation: opened.session.generation,
      observationId: opened.observation.observationId,
      controlLeaseId: lease,
      action: { type: 'fill', target: { kind: 'ref', ref: opened.observation.elements.find((el) => el.name === 'Name')!.ref }, text: 'X' }
    }))
    expect(staleAfterRelease.ok).toBe(false)
    const fresh = await backend.call(req('observe', { sessionId: opened.session.id }))
    expect(fresh.ok).toBe(true)
    expect((fresh.result as BrowserObservation).generation).toBeGreaterThan(opened.session.generation)
  })

  it('rejects stale guest, owner, epoch, and navigation; does not detach a foreign debugger', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    const backend = new ElectronAttachedBrowserBackend({
      registry,
      policy: createLoopbackAttachedPolicy(),
      journal: memoryJournal()
    })
    const opened = await openSession(backend)
    pair.guest.navigate('http://127.0.0.1:1/other.html')
    pair.debugger.emitEvent('Page.frameNavigated', { frame: { id: 'frm_nav', loaderId: 'ldr_nav', url: 'http://127.0.0.1:1/other.html' } })
    const staleNav = await backend.call(req('act', {
      requestId: 'nav',
      sessionId: opened.session.id,
      tabId: opened.observation.tabId,
      generation: opened.session.generation,
      observationId: opened.observation.observationId,
      controlLeaseId: opened.session.controlLeaseId,
      action: { type: 'click', target: { kind: 'ref', ref: opened.observation.elements.find((el) => el.name === 'Save')!.ref } }
    }))
    expect(staleNav.ok).toBe(false)

    backend.revokeProfileEpoch(profileId, 'epoch_2')
    const staleEpoch = await backend.call(req('observe', { sessionId: opened.session.id }))
    expect(staleEpoch.ok).toBe(false)
    expect(staleEpoch.error?.code).toMatch(/session_closed|profile_mismatch|worker_disconnected/)

    const foreignReg = new TrustedGuestRegistry({ ownerBinding: () => true })
    const foreign = createFakeGuestPair({ profileId })
    foreign.debugger.markForeignAttached()
    foreignReg.registerGuest({
      guest: foreign.guest,
      owner: foreign.owner,
      profileId,
      profileEpoch,
      uiTabId: 'uitab_foreign',
      thread: { kind: 'thread', threadId }
    })
    const foreignBackend = new ElectronAttachedBrowserBackend({
      registry: foreignReg,
      policy: createLoopbackAttachedPolicy(),
      journal: memoryJournal()
    })
    const foreignOpen = await foreignBackend.call(req('session.open', { uiTabId: 'uitab_foreign', threadId }))
    expect(foreignOpen.ok).toBe(false)
    expect(foreignOpen.error?.message).toMatch(/another feature/i)
    expect(foreign.debugger.foreignAttached).toBe(true)
    expect(foreign.debugger.attached).toBe(false)
  })

  it('fences stale steps and reports unknown effect when external navigation interrupts raw input', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    const journal = memoryJournal()
    const backend = new ElectronAttachedBrowserBackend({
      registry,
      policy: createLoopbackAttachedPolicy(),
      journal
    })
    const opened = await openSession(backend)
    const release = pair.debugger.holdMethod('Input.dispatchMouseEvent')
    const action = backend.call(req('act', {
      requestId: 'navigate-during-input',
      sessionId: opened.session.id,
      tabId: opened.observation.tabId,
      generation: opened.session.generation,
      observationId: opened.observation.observationId,
      controlLeaseId: opened.session.controlLeaseId,
      action: {
        type: 'click',
        target: { kind: 'ref', ref: opened.observation.elements.find((element) => element.name === 'Save')!.ref }
      }
    }))
    await pair.debugger.waitUntilHeld('Input.dispatchMouseEvent')
    pair.guest.navigate('http://127.0.0.1:1/external-navigation')
    release()
    const response = await action
    expect(response.ok).toBe(true)
    expect((response.result as BrowserActionResult).outcome).toBe('unknown-effect')
    // What stopped it is reported as it was: the new document cancelled the step, the debugger did not go away.
    expect((response.result as BrowserActionResult).code).toBe('cancelled')
    // A step made for the old document is refused; the generation and the control lease are unchanged (only a change
    // of control moves them), so the agent's next step from a fresh observation works.
    const stale = await backend.call(req('act', {
      requestId: 'after-navigation', sessionId: opened.session.id, tabId: opened.observation.tabId,
      generation: opened.session.generation, observationId: opened.observation.observationId,
      controlLeaseId: opened.session.controlLeaseId,
      action: { type: 'click', target: { kind: 'ref', ref: opened.observation.elements.find((element) => element.name === 'Save')!.ref } }
    }))
    expect(stale.error?.code).toBe('stale_observation')
    expect(journal.records).toContainEqual(expect.objectContaining({
      requestId: 'navigate-during-input', phase: 'outcome', outcome: 'unknown-effect'
    }))
  })

  it('retains shutdown ownership across timeout and retry', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    let releaseHold = () => undefined
    let holdObserve = false
    const backend = new ElectronAttachedBrowserBackend({
      registry,
      policy: createLoopbackAttachedPolicy(),
      journal: memoryJournal(),
      interceptCommand: async (method) => {
        if (holdObserve && method === 'Accessibility.getFullAXTree') {
          await new Promise<void>((resolve) => { releaseHold = resolve })
        }
      }
    })
    const opened = await openSession(backend)
    holdObserve = true
    const pending = backend.call(req('observe', { sessionId: opened.session.id }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(backend.getActiveCount()).toBe(1)
    backend.beginShutdown()
    await expect(backend.shutdown({ timeoutMs: 30 })).rejects.toThrow(/timed out/)
    expect(backend.getActiveCount()).toBe(1)
    const retry = backend.shutdown({ timeoutMs: 2_000 })
    releaseHold()
    await pending
    await retry
    expect(backend.getActiveCount()).toBe(0)
    expect(pair.guest.isDestroyed()).toBe(false)
  })

  it('retains a timed-out raw Electron command until its actual promise settles', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    const backend = new ElectronAttachedBrowserBackend({
      registry,
      policy: createLoopbackAttachedPolicy(),
      journal: memoryJournal()
    })
    const opened = await openSession(backend)
    const release = pair.debugger.holdMethod('Input.dispatchMouseEvent')
    const pending = backend.call(
      req('act', {
        requestId: 'raw-timeout',
        sessionId: opened.session.id,
        tabId: opened.observation.tabId,
        generation: opened.session.generation,
        observationId: opened.observation.observationId,
        controlLeaseId: opened.session.controlLeaseId,
        action: {
          type: 'click',
          target: { kind: 'ref', ref: opened.observation.elements.find((element) => element.name === 'Save')!.ref }
        }
      }),
      { timeoutMs: 100 }
    )
    await pair.debugger.waitUntilHeld('Input.dispatchMouseEvent')
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(backend.getActiveCount()).toBe(1)
    await expect(backend.shutdown({ timeoutMs: 30 })).rejects.toThrow(/timed out/)
    expect(backend.getActiveCount()).toBe(1)
    release()
    const result = await pending
    expect(result.ok).toBe(true)
    expect((result.result as BrowserActionResult).outcome).toBe('unknown-effect')
    await backend.shutdown({ timeoutMs: 2_000 })
    expect(backend.getActiveCount()).toBe(0)
    expect(pair.guest.isDestroyed()).toBe(false)
  })
})

function actReq(opened: { session: BrowserSessionRecord }, observation: { tabId: string; observationId: string; generation?: number }, action: Record<string, unknown>, requestId = 'act_' + randomUUID()) {
  return req('act', {
    requestId,
    sessionId: opened.session.id,
    tabId: observation.tabId,
    generation: observation.generation ?? opened.session.generation,
    observationId: observation.observationId,
    controlLeaseId: opened.session.controlLeaseId,
    action
  })
}

function attachedBackend(registry: TrustedGuestRegistry, artifacts = false) {
  let artifactPort
  if (artifacts) {
    const root = makeAttachedTempRoot()
    ownedRoots.push(root)
    artifactPort = createFilesystemArtifactPort(root)
  }
  return new ElectronAttachedBrowserBackend({
    registry,
    policy: createLoopbackAttachedPolicy(),
    journal: memoryJournal(),
    ...(artifactPort ? { artifacts: artifactPort } : {})
  })
}

describe('attached session fencing and parity with the managed browser', () => {
  it('keeps the generation and refs across a hash change, invalidates a real navigation once, and moves the generation only on takeover', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    const backend = attachedBackend(registry)
    const opened = await openSession(backend)
    const save = opened.observation.elements.find((el) => el.name === 'Save')!

    pair.page.url = 'http://127.0.0.1:1/page.html#section'
    pair.guest.navigateInPage('http://127.0.0.1:1/page.html#section')
    const clicked = await backend.call(actReq(opened, opened.observation, { type: 'click', target: { kind: 'ref', ref: save.ref } }))
    expect(clicked.ok, JSON.stringify(clicked.error)).toBe(true)
    const afterHash = (clicked.result as BrowserActionResult).observation!
    expect(afterHash.generation).toBe(opened.session.generation)
    expect(afterHash.url).toContain('#section')

    // One navigation, reported by the debugger and by the guest: the document changes once.
    pair.page.loaderId = 'ldr_other'
    pair.debugger.emitEvent('Page.frameNavigated', { frame: { id: pair.page.frameId, loaderId: 'ldr_other', url: 'http://127.0.0.1:1/other.html' } })
    const between = await backend.call(req('observe', { sessionId: opened.session.id }))
    expect(between.ok).toBe(true)
    const betweenObservation = between.result as BrowserObservation
    pair.guest.navigate('http://127.0.0.1:1/other.html')
    const fresh = betweenObservation.elements.find((el) => el.name === 'Save')!
    const afterNav = await backend.call(actReq(opened, betweenObservation, { type: 'click', target: { kind: 'ref', ref: fresh.ref } }))
    expect(afterNav.ok, JSON.stringify(afterNav.error)).toBe(true)
    expect((afterNav.result as BrowserActionResult).observation!.generation).toBe(opened.session.generation)
    // The old document's refs are refused.
    const stale = await backend.call(actReq(opened, afterHash, { type: 'click', target: { kind: 'ref', ref: afterHash.elements.find((el) => el.name === 'Save')!.ref } }))
    expect(stale.error?.code).toBe('stale_observation')

    const taken = await backend.call(req('control.take', { sessionId: opened.session.id, owner: 'agent' }))
    expect(taken.ok).toBe(true)
    expect((taken.result as { generation: number }).generation).toBe(opened.session.generation + 1)
    await backend.shutdown()
  })

  it('attaches its debugger again after it was detached under it, while the tab lives, and the next action works', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    const backend = attachedBackend(registry)
    const opened = await openSession(backend)
    // Detached under the session (the session's own detach after a timed-out command, or after a failed focus restore):
    // the tab is still there.
    pair.debugger.detach()
    expect(pair.debugger.attached).toBe(false)
    const observed = await backend.call(req('observe', { sessionId: opened.session.id }))
    expect(observed.ok, JSON.stringify(observed.error)).toBe(true)
    expect(pair.debugger.attached).toBe(true)
    const observation = observed.result as BrowserObservation
    const filled = await backend.call(actReq(opened, observation, { type: 'fill', target: { kind: 'ref', ref: observation.elements.find((el) => el.name === 'Name')!.ref }, text: 'Ada' }))
    expect(filled.ok, JSON.stringify(filled.error)).toBe(true)
    expect(pair.page.nameValue).toBe('Ada')
    // Detached again, then the next call is an action on the page read before: the debugger comes back, and the old
    // reading is refused as stale (its elements may be another renderer's), never as a dead session.
    pair.debugger.detach()
    const after = (filled.result as BrowserActionResult).observation!
    const old = await backend.call(actReq(opened, after, { type: 'click', target: { kind: 'ref', ref: after.elements.find((el) => el.name === 'Save')!.ref } }))
    expect(old.error?.code).toMatch(/^stale_/)
    const again = await backend.call(req('observe', { sessionId: opened.session.id }))
    expect(again.ok, JSON.stringify(again.error)).toBe(true)
    const fresh = again.result as BrowserObservation
    const clicked = await backend.call(actReq(opened, fresh, { type: 'click', target: { kind: 'ref', ref: fresh.elements.find((el) => el.name === 'Save')!.ref } }))
    expect(clicked.ok, JSON.stringify(clicked.error)).toBe(true)
    expect(pair.page.result).toContain('saved:Ada')
    await backend.shutdown()
  })

  it('ends the session after three failed tries in a row to attach its debugger again, and later calls fail at once', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    const backend = attachedBackend(registry)
    const opened = await openSession(backend)
    // A hung renderer: the debugger attaches, but the page never takes the commands that make it usable.
    const send = pair.debugger.sendCommand.bind(pair.debugger)
    let enables = 0
    vi.spyOn(pair.debugger, 'sendCommand').mockImplementation(async (method, params, sessionId) => {
      if (method === 'Page.enable') { enables += 1; throw new Error('Page.enable failed: renderer not responding') }
      return send(method, params, sessionId)
    })
    pair.debugger.detach()
    const codes: Array<string | undefined> = []
    for (let call = 0; call < 3; call++) codes.push((await backend.call(req('observe', { sessionId: opened.session.id }))).error?.code)
    expect(enables).toBe(3)
    expect(codes[0]).not.toBe('worker_disconnected')
    expect(codes[2]).toBe('worker_disconnected')
    const later = await backend.call(req('observe', { sessionId: opened.session.id }))
    expect(later.error?.code).toMatch(/session_closed|worker_disconnected/)
    expect(enables).toBe(3)
    await backend.shutdown()
  })

  it('ends the session when its tab itself is gone, not only its debugger', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    const backend = attachedBackend(registry)
    const opened = await openSession(backend)
    // What ends the session is the registry path, not the debugger's detach: the guest's destroyed event drops its record
    // (`registry.ts`, `onDestroyed` → `drop`), the backend's `onRevoked` listener calls the session's `dropTab`, and
    // `dropTab` of the session's first tab marks it disconnected.
    pair.guest.destroy()
    const observed = await backend.call(req('observe', { sessionId: opened.session.id }))
    expect(observed.ok).toBe(false)
    expect(observed.error?.code).toMatch(/session_closed|worker_disconnected/)
    await backend.shutdown()
  })

  it('runs distinct navigations and hash routes without no_progress, finishes a hash route at once, and still stops repeated no-ops', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    registerPair(registry).debugger.replayLoad = true
    const backend = attachedBackend(registry)
    const opened = await openSession(backend)
    let observation = opened.observation
    const urls = ['http://127.0.0.1:1/a.html', 'http://127.0.0.1:1/b.html', 'http://127.0.0.1:1/b.html#one', 'http://127.0.0.1:1/b.html#two', 'http://127.0.0.1:1/c.html']
    for (const url of urls) {
      const startedAt = Date.now()
      const response = await backend.call(actReq(opened, observation, { type: 'navigate', url }))
      expect(response.ok, `${url}: ${JSON.stringify(response.error)}`).toBe(true)
      observation = (response.result as BrowserActionResult).observation!
      expect(observation.url).toBe(url)
      if (url.includes('#')) expect(Date.now() - startedAt).toBeLessThan(1_000)
    }

    const same = 'http://127.0.0.1:1/c.html'
    const results = []
    for (let index = 0; index < 4; index += 1) {
      const response = await backend.call(actReq(opened, observation, { type: 'navigate', url: same }))
      if (response.ok) observation = (response.result as BrowserActionResult).observation!
      results.push(response)
    }
    // The first of these is the same as the last distinct one: five identical navigations in all, the fourth repeat stops.
    expect(results.slice(0, 2).every((response) => response.ok)).toBe(true)
    expect(results.at(-1)!.ok).toBe(false)
    expect(results.at(-1)!.error?.code).toBe('no_progress')
    await backend.shutdown()
  }, 30_000)

  it('clicks an image point of a screenshot taken before a find, at a pixel ratio of 1.25', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    pair.page.screenshotSize = { width: 1600, height: 900 }
    pair.page.extraNodes = [{ backendNodeId: 20, role: 'button', name: 'Wide', tag: 'BUTTON', type: '', x: 200, y: 210, width: 60, height: 30, clickResult: 'wide-clicked' }]
    const backend = attachedBackend(registry, true)
    const opened = await openSession(backend)
    const shot = await backend.call(req('observe', { sessionId: opened.session.id, includeScreenshot: true }))
    expect(shot.ok, JSON.stringify(shot.error)).toBe(true)
    const screenshot = shot.result as BrowserObservation
    expect(screenshot.screenshot?.cssToImageScaleX).toBe(1.25)
    const found = await backend.call(req('find', { sessionId: opened.session.id, name: 'Wide' }))
    expect(found.ok).toBe(true)
    const result = found.result as { generation: number; controlLeaseId: string; elements: unknown[] }
    expect(result.generation).toBe(opened.session.generation)
    expect(result.controlLeaseId).toBe(opened.session.controlLeaseId)
    expect(result.elements).toHaveLength(1)
    // (265, 282) in the picture is (212, 225.6) in CSS pixels: CDP is asked for whole pixels only.
    const clicked = await backend.call(actReq(opened, screenshot, { type: 'click', target: { kind: 'image-point', point: { x: 265, y: 282 } } }))
    expect(clicked.ok, JSON.stringify(clicked.error)).toBe(true)
    expect((clicked.result as BrowserActionResult).outcome).toBe('verified')
    expect(pair.page.result).toBe('wide-clicked')

    const plain = await backend.call(req('observe', { sessionId: opened.session.id }))
    const noShot = await backend.call(actReq(opened, plain.result as BrowserObservation, { type: 'click', target: { kind: 'image-point', point: { x: 265, y: 282 } } }))
    expect(noShot.error?.code).toBe('stale_observation')
    expect(noShot.error?.message).toMatch(/no screenshot/)
    await backend.shutdown()
  })

  it('refuses an image point after the page scrolled or changed route, while refs keep working', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    pair.page.screenshotSize = { width: 1280, height: 720 }
    const backend = attachedBackend(registry, true)
    const opened = await openSession(backend)
    const point = { x: 50, y: 52 } // on Save
    const shoot = async () => (await backend.call(req('observe', { sessionId: opened.session.id, includeScreenshot: true }))).result as BrowserObservation

    const shot = await shoot()
    pair.page.scrollY = 40
    const scrolled = await backend.call(actReq(opened, shot, { type: 'click', target: { kind: 'image-point', point } }))
    expect(scrolled.error?.code).toBe('stale_observation')
    expect(pair.page.result).toBe('idle')
    const byRef = await backend.call(actReq(opened, shot, { type: 'click', target: { kind: 'ref', ref: shot.elements.find((el) => el.name === 'Save')!.ref } }))
    expect(byRef.ok, JSON.stringify(byRef.error)).toBe(true)

    pair.page.result = 'idle'
    const second = await shoot()
    pair.page.url = 'http://127.0.0.1:1/page.html#other-view'
    pair.guest.navigateInPage(pair.page.url)
    const routed = await backend.call(actReq(opened, second, { type: 'click', target: { kind: 'image-point', point } }))
    expect(routed.error?.code).toBe('stale_observation')
    expect(pair.page.result).toBe('idle')
    const refAfterRoute = await backend.call(actReq(opened, second, { type: 'click', target: { kind: 'ref', ref: second.elements.find((el) => el.name === 'Save')!.ref } }))
    expect(refAfterRoute.ok, JSON.stringify(refAfterRoute.error)).toBe(true)
    expect((refAfterRoute.result as BrowserActionResult).observation!.generation).toBe(opened.session.generation)
    await backend.shutdown()
  })

  it('refuses the points of a screenshot written while the page changed route, and keeps its refs', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    pair.page.screenshotSize = { width: 1280, height: 720 }
    const root = makeAttachedTempRoot()
    ownedRoots.push(root)
    const real = createFilesystemArtifactPort(root)
    let hold: { entered: () => void; release: Promise<void> } | undefined
    const artifacts = {
      ...real,
      async write(input: Parameters<typeof real.write>[0]) {
        if (hold) { hold.entered(); await hold.release }
        return real.write(input)
      }
    }
    const backend = new ElectronAttachedBrowserBackend({ registry, policy: createLoopbackAttachedPolicy(), journal: memoryJournal(), artifacts })
    const opened = await openSession(backend)
    const point = { x: 50, y: 52 } // on Save

    let release!: () => void
    let entered!: () => void
    const writing = new Promise<void>((resolve) => { entered = resolve })
    hold = { entered, release: new Promise<void>((resolve) => { release = resolve }) }
    const observing = backend.call(req('observe', { sessionId: opened.session.id, includeScreenshot: true }))
    await writing
    pair.page.url = 'http://127.0.0.1:1/page.html#other-view'
    pair.guest.navigateInPage(pair.page.url)
    hold = undefined
    release()
    const raced = (await observing).result as BrowserObservation
    expect(raced.warnings).toContain('route-changed-during-screenshot')
    const byPoint = await backend.call(actReq(opened, raced, { type: 'click', target: { kind: 'image-point', point } }))
    expect(byPoint.error?.code).toBe('stale_observation')
    expect(pair.page.result).toBe('idle')
    const byRef = await backend.call(actReq(opened, raced, { type: 'click', target: { kind: 'ref', ref: raced.elements.find((el) => el.name === 'Save')!.ref } }))
    expect(byRef.ok, JSON.stringify(byRef.error)).toBe(true)

    // A capture with no route change in between keeps its points.
    pair.page.result = 'idle'
    const plain = (await backend.call(req('observe', { sessionId: opened.session.id, includeScreenshot: true }))).result as BrowserObservation
    expect(plain.warnings).not.toContain('route-changed-during-screenshot')
    const clicked = await backend.call(actReq(opened, plain, { type: 'click', target: { kind: 'image-point', point } }))
    expect(clicked.ok, JSON.stringify(clicked.error)).toBe(true)
    expect(pair.page.result).toContain('saved:')
    await backend.shutdown()
  })

  it('refuses a key press made for the previous document', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    const backend = attachedBackend(registry)
    const opened = await openSession(backend)
    pair.guest.navigate('http://127.0.0.1:1/next.html')
    const stale = await backend.call(actReq(opened, opened.observation, { type: 'key', key: 'Enter' }))
    expect(stale.error?.code).toBe('stale_observation')
    const fresh = (await backend.call(req('observe', { sessionId: opened.session.id }))).result as BrowserObservation
    const pressed = await backend.call(actReq(opened, fresh, { type: 'key', key: 'Enter' }))
    expect(pressed.ok, JSON.stringify(pressed.error)).toBe(true)
    await backend.shutdown()
  })

  it('scopes observe, find and extract to the element a ref names and what it holds', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    pair.page.extraNodes = [
      { backendNodeId: 30, role: 'region', name: 'Panel', tag: 'DIV', type: '', x: 300, y: 300, width: 300, height: 120 },
      { backendNodeId: 31, role: 'button', name: 'Inner action', tag: 'BUTTON', type: '', x: 310, y: 310, width: 100, height: 24 },
      { backendNodeId: 32, role: 'generic', name: 'Inner text', tag: 'P', type: '', x: 310, y: 350, width: 200, height: 20 }
    ]
    const backend = attachedBackend(registry)
    const opened = await openSession(backend)
    const panel = opened.observation.elements.find((el) => el.name === 'Panel')!
    expect(opened.observation.warnings).not.toContain('oopif-unsupported')

    const observed = await backend.call(req('observe', { sessionId: opened.session.id, ref: panel.ref }))
    expect(observed.ok, JSON.stringify(observed.error)).toBe(true)
    expect((observed.result as BrowserObservation).elements.map((el) => el.name).sort()).toEqual(['Inner action', 'Inner text', 'Panel'])

    const found = await backend.call(req('find', { sessionId: opened.session.id, ref: panel.ref, role: 'button' }))
    expect(found.ok, JSON.stringify(found.error)).toBe(true)
    expect((found.result as { elements: BrowserObservation['elements'] }).elements.map((el) => el.name)).toEqual(['Inner action'])

    const extracted = await backend.call(req('extract', { sessionId: opened.session.id, ref: panel.ref }))
    expect(extracted.ok, JSON.stringify(extracted.error)).toBe(true)
    const text = (extracted.result as { text: string }).text
    expect(text).toContain('Inner action')
    expect(text).toContain('Inner text')
    expect(text).not.toContain('Save')
    await backend.shutdown()
  })

  it('waits for an element to disappear instead of passing at once, and checks the document is ready', async () => {
    const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
    const pair = registerPair(registry)
    pair.page.extraNodes = [{ backendNodeId: 40, role: 'button', name: 'Going', tag: 'BUTTON', type: '', x: 10, y: 200, width: 80, height: 24 }]
    const backend = attachedBackend(registry)
    const opened = await openSession(backend)
    const going = opened.observation.elements.find((el) => el.name === 'Going')!
    const startedAt = Date.now()
    setTimeout(() => { pair.page.extraNodes = [] }, 400)
    const waited = await backend.call(req('wait', { sessionId: opened.session.id, observationId: opened.observation.observationId, condition: { type: 'element', ref: going.ref, state: 'hidden' }, timeoutMs: 3_000 }))
    expect(waited.ok, JSON.stringify(waited.error)).toBe(true)
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(350)
    expect((waited.result as BrowserObservation).elements.some((el) => el.name === 'Going')).toBe(false)

    pair.page.readyState = 'loading'
    const notReady = await backend.call(req('wait', { sessionId: opened.session.id, condition: { type: 'document-ready' }, timeoutMs: 300 }))
    expect(notReady.error?.code).toBe('timeout')
    pair.page.readyState = 'interactive'
    const ready = await backend.call(req('wait', { sessionId: opened.session.id, condition: { type: 'document-ready' }, timeoutMs: 1_000 }))
    expect(ready.ok, JSON.stringify(ready.error)).toBe(true)
    await backend.shutdown()
  })
})

describe('hidden Electron live webview fixture', () => {
  it('attaches to an existing guest, drives the live page, and preserves the human tab', async () => {
    const root = makeAttachedTempRoot()
    ownedRoots.push(root)
    const fixtureDir = dirname(fileURLToPath(new URL('./fixtures/agent-platform/electron-attached-browser/run-electron-fixture.mjs', import.meta.url)))
    const buildDir = resolve(root, 'build')
    const evidencePath = resolve(root, 'evidence.json')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(buildDir, { recursive: true })
    await mkdir(resolve(root, 'artifacts'), { recursive: true })
    await mkdir(resolve(root, 'electron-user-data'), { recursive: true })
    await build({
      bundle: true,
      platform: 'node',
      format: 'esm',
      sourcemap: false,
      logLevel: 'warning',
      packages: 'external',
      banner: {
        js: "import { fileURLToPath as __fixtureFileURLToPath } from 'node:url'; import { dirname as __fixtureDirname } from 'node:path'; const __filename = __fixtureFileURLToPath(import.meta.url); const __dirname = __fixtureDirname(__filename);"
      },
      entryPoints: [resolve(fixtureDir, 'electron-main.ts')],
      outfile: resolve(buildDir, 'main.mjs'),
      external: ['electron']
    })
    const env = {
      ...process.env,
      MOUSSE_ATTACHED_EVIDENCE: evidencePath,
      MOUSSE_ATTACHED_ARTIFACTS: resolve(root, 'artifacts'),
      MOUSSE_ATTACHED_USER_DATA: resolve(root, 'electron-user-data'),
      MOUSSE_ATTACHED_HOST_HTML: resolve(fixtureDir, 'host.html'),
      MOUSSE_ATTACHED_PAGE_HTML: resolve(fixtureDir, 'site', 'page.html')
    }
    delete env.ELECTRON_RUN_AS_NODE
    const stderr: string[] = []
    const code = await new Promise<number>((resolveExit, reject) => {
      const child = spawn(electron as unknown as string, [resolve(buildDir, 'main.mjs')], {
        cwd: resolve(fixtureDir, '../../../..'),
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      child.stderr.on('data', (chunk) => { stderr.push(String(chunk)); process.stderr.write(chunk) })
      child.stdout.on('data', (chunk) => process.stdout.write(chunk))
      child.once('error', reject)
      child.once('exit', (exitCode) => resolveExit(exitCode ?? 1))
    })
    if (!existsSync(evidencePath)) {
      throw new Error(`electron fixture produced no evidence (exit ${code}): ${stderr.join('').slice(-4000)}`)
    }
    const evidence = JSON.parse(readFileSync(evidencePath, 'utf8')) as {
      passed?: boolean
      error?: string
      hostMarkAfterReload?: string
      guestMarkAfterReload?: string
      hostMarkAfterBack?: string
      urlAfterBack?: string
      liveName?: string
      liveResult?: string
      formStillAda?: string
      cookie?: string
      posts?: number
      postsAfterHold?: number
      screenshot?: boolean
      guestAliveAfterClose?: boolean
      unsupportedCode?: string
      uploadedFile?: string
      outsideUploadCode?: string | null
      escapeUploadCode?: string | null
      linkUploadCode?: string | null
      fileAfterRefusals?: string
      staleActCode?: string | null
      staleAfterHumanCode?: string | null
    }
    expect(evidence.passed, evidence.error ?? JSON.stringify(evidence)).toBe(true)
    expect(code).toBe(0)
    // The agent's reload reloaded its page and left the window around it (and every other tab) alone.
    expect(evidence.hostMarkAfterReload).toBe('kept')
    expect(evidence.guestMarkAfterReload).toBe('reloaded')
    expect(evidence.hostMarkAfterBack).toBe('kept')
    expect(evidence.urlAfterBack).toMatch(/\/page\.html$/)
    expect(evidence.liveName).toBe('Ada')
    expect(evidence.liveResult).toContain('saved:Ada')
    expect(evidence.formStillAda).toBe('Ada')
    expect(evidence.cookie).toContain('recovery=kept')
    expect(evidence.posts).toBe(1)
    expect(evidence.postsAfterHold).toBe(1)
    expect(evidence.screenshot).toBe(true)
    expect(evidence.guestAliveAfterClose).toBe(true)
    expect(evidence.unsupportedCode).toBe('unsupported')
    expect(evidence.uploadedFile).toBe('cv.txt:5')
    expect(evidence.outsideUploadCode).toBe('artifact_denied')
    expect(evidence.escapeUploadCode).toBe('artifact_denied')
    // A link in the uploads folder that leads out of it (no links without rights on Windows).
    expect(evidence.linkUploadCode).toEqual(process.platform === 'win32' ? expect.stringMatching(/artifact_denied|no-link/) : 'artifact_denied')
    expect(evidence.fileAfterRefusals).toBe('cv.txt')
    expect(evidence.staleActCode).toBeTruthy()
    expect(evidence.staleAfterHumanCode).toBeTruthy()
  }, 120_000)
})

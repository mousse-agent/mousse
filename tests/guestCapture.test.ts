import { describe, expect, it } from 'vitest'
import { GuestCaptureService, type GuestCaptureOwner } from '../src/main/browser/automation/guestCapture'
import type { GuestCaptureHandle, GuestCapturedImage } from '../src/main/browser/automation/guestHandle'
import { TrustedGuestRegistry } from '../src/main/browser/automation/registry'
import { createFakeGuestPair } from './fixtures/agent-platform/electron-attached-browser/fakeGuest'

/** A guest's native capture whose pictures the test hands out one by one. */
class FakeCapture implements GuestCaptureHandle {
  throttling = true
  resident = false
  calls = 0
  private readonly pending: Array<{ resolve: (image: GuestCapturedImage | null) => void; reject: (error: Error) => void }> = []
  private readonly documentListeners = new Set<() => void>()
  captureHidden(): Promise<GuestCapturedImage | null> {
    this.calls += 1
    return new Promise((resolve, reject) => this.pending.push({ resolve, reject }))
  }
  /** Settles the oldest outstanding native capture. */
  paint(image: GuestCapturedImage | null = { mediaType: 'image/jpeg', bytes: new Uint8Array([1, 2, 3]), width: 640, height: 400 }) {
    this.pending.shift()?.resolve(image)
  }
  /** Fails the oldest outstanding native capture, as Electron does for a surface with no frame. */
  fail() {
    this.pending.shift()?.reject(new Error('UnknownVizError'))
  }
  getBackgroundThrottling() { return this.throttling }
  setBackgroundThrottling(allowed: boolean) { this.throttling = allowed }
  async holdResidency() { this.resident = true; return async () => { this.resident = false } }
  onDocumentChanged(listener: () => void) { this.documentListeners.add(listener); return () => this.documentListeners.delete(listener) }
  changeDocument() { for (const listener of this.documentListeners) listener() }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function setup(options: { timeoutMs?: number; maxBytes?: number } = {}) {
  const profileId = 'prof_capture'
  const registry = new TrustedGuestRegistry({ ownerBinding: () => true })
  const { owner, guest } = createFakeGuestPair({ profileId })
  const capture = new FakeCapture()
  Object.assign(guest, { capture })
  registry.registerGuest({ guest, owner, profileId, profileEpoch: 'epoch_1', uiTabId: 'uitab_a', thread: { kind: 'thread', threadId: 'thread_a' } })
  const tab = { owner: { kind: 'thread', threadId: 'thread_a' } as GuestCaptureOwner, generation: 0, registered: true }
  // The window's side of an owner change: the generation moves, then the service hears of it, before anyone else.
  const moveTo = (next: GuestCaptureOwner) => { tab.generation += 1; service.ownerChanged('uitab_a'); tab.owner = next }
  const service = new GuestCaptureService({
    registry, timeoutMs: options.timeoutMs ?? 1_000, residencyWaitMs: 50, ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}),
    binding: { current: (uiTabId) => (uiTabId === 'uitab_a' && tab.registered ? { owner: tab.owner, generation: tab.generation } : null) }
  })
  return { registry, guest, capture, service, moveTo, tab }
}

describe('GuestCaptureService', () => {
  it('opens a watch only under the tab\'s current owner, and keeps the guest painted until the last watch ends', async () => {
    const t = setup()
    expect(() => t.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'thread', threadId: 'thread_b' } })).toThrow(/another owner/)
    expect(() => t.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'free' } })).toThrow(/another owner/)
    expect(() => t.service.watch({ uiTabId: 'uitab_other', owner: { kind: 'thread', threadId: 'thread_a' } })).toThrow(/not registered/)
    const first = t.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'thread', threadId: 'thread_a' } })
    const second = t.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'thread', threadId: 'thread_a' } })
    await tick()
    expect(t.capture.throttling).toBe(false)
    expect(t.capture.resident).toBe(true)
    first.close()
    expect(t.capture.throttling).toBe(false)
    second.close()
    await tick()
    expect(t.capture.throttling).toBe(true)
    expect(t.capture.resident).toBe(false)
    // A guest that was not throttled stays so.
    t.capture.throttling = false
    t.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'thread', threadId: 'thread_a' } }).close()
    expect(t.capture.throttling).toBe(false)
  })

  it('returns fresh pictures in order and lets only one native capture run per guest', async () => {
    const t = setup()
    const a = t.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'thread', threadId: 'thread_a' } })
    const b = t.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'thread', threadId: 'thread_a' } })
    const pending = a.capture()
    expect(await b.capture()).toEqual({ ok: false, reason: 'busy' })
    await tick(); await tick()
    t.capture.paint()
    expect(await pending).toMatchObject({ ok: true, frame: { mediaType: 'image/jpeg', width: 640, height: 400, sequence: 1 } })
    const next = a.capture()
    await tick(); await tick()
    t.capture.paint()
    expect(await next).toMatchObject({ ok: true, frame: { sequence: 2 } })
    expect(t.capture.calls).toBe(2)
  })

  it('drops a capture that times out and starts no other against the guest until it settles, without touching the debugger', async () => {
    const t = setup({ timeoutMs: 20 })
    const watch = t.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'thread', threadId: 'thread_a' } })
    t.guest.debugger.attach('1.3')
    expect(await watch.capture()).toEqual({ ok: false, reason: 'timeout' })
    expect(await watch.capture()).toEqual({ ok: false, reason: 'busy' })
    // A new watch on the same guest is still held off by the outstanding capture.
    watch.close()
    const again = t.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'thread', threadId: 'thread_a' } })
    expect(await again.capture()).toEqual({ ok: false, reason: 'busy' })
    expect(t.capture.calls).toBe(1)
    expect(t.guest.debugger.isAttached()).toBe(true)
    t.capture.paint()
    await tick()
    const fresh = again.capture()
    await tick(); await tick()
    t.capture.paint()
    expect((await fresh).ok).toBe(true)
  })

  it('drops the picture and ends the watch when the tab changes owner during the capture, with the same page and guest', async () => {
    const t = setup()
    const watch = t.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'thread', threadId: 'thread_a' } })
    const events: unknown[] = []
    watch.onEvent((event) => events.push(event))
    const pending = watch.capture()
    await tick(); await tick()
    expect(t.capture.calls).toBe(1)
    t.moveTo({ kind: 'free' })
    // Ended synchronously, before anyone else could hear of the move.
    expect(watch.ended).toBe(true)
    expect(events).toEqual([{ kind: 'ended', reason: 'owner-changed' }])
    // The capture in flight returns now: once the guest is throttled again, its native picture may never come.
    expect(await pending).toEqual({ ok: false, reason: 'stale-binding' })
    expect(await watch.capture()).toEqual({ ok: false, reason: 'stale-binding' })
    t.capture.paint()
    // Moving back does not revive the old watch; a new one needs the new owner.
    t.moveTo({ kind: 'thread', threadId: 'thread_a' })
    expect(await watch.capture()).toEqual({ ok: false, reason: 'stale-binding' })
    expect(t.capture.throttling).toBe(true)
  })

  it('drops a picture taken across a document change and tells the watch to clear old pictures', async () => {
    const t = setup()
    const watch = t.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'thread', threadId: 'thread_a' } })
    const events: unknown[] = []
    watch.onEvent((event) => events.push(event))
    const pending = watch.capture()
    await tick(); await tick()
    t.capture.changeDocument()
    t.capture.paint()
    expect(await pending).toEqual({ ok: false, reason: 'stale-document' })
    expect(events).toEqual([{ kind: 'document-changed' }])
    const next = watch.capture()
    await tick(); await tick()
    t.capture.paint()
    expect((await next).ok).toBe(true)
  })

  it('drops the picture and ends the watch when the tab closes or is unregistered during the capture', async () => {
    const closed = setup()
    const watch = closed.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'thread', threadId: 'thread_a' } })
    const pending = watch.capture()
    await tick(); await tick()
    closed.guest.destroy()
    closed.capture.paint()
    expect(await pending).toEqual({ ok: false, reason: 'closed' })
    expect(watch.ended).toBe(true)

    const revoked = setup()
    const other = revoked.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'thread', threadId: 'thread_a' } })
    const during = other.capture()
    await tick(); await tick()
    revoked.registry.revokeUiTab('uitab_a')
    revoked.capture.paint()
    expect(await during).toEqual({ ok: false, reason: 'closed' })
    expect(revoked.capture.throttling).toBe(true)
  })

  it('reports why a native capture failed: the tab closing, or a plain failure the caller may retry', async () => {
    const t = setup()
    const watch = t.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'thread', threadId: 'thread_a' } })
    const plain = watch.capture()
    await tick(); await tick()
    t.capture.fail()
    expect(await plain).toEqual({ ok: false, reason: 'failed' })
    expect(watch.ended).toBe(false)
    const closing = watch.capture()
    await tick(); await tick()
    t.tab.registered = false
    t.capture.fail()
    expect(await closing).toEqual({ ok: false, reason: 'closed' })
    expect(watch.ended).toBe(true)
  })

  it('drops an empty or oversized picture', async () => {
    const t = setup({ maxBytes: 4 })
    const watch = t.service.watch({ uiTabId: 'uitab_a', owner: { kind: 'thread', threadId: 'thread_a' } })
    const empty = watch.capture()
    await tick(); await tick()
    t.capture.paint(null)
    expect(await empty).toEqual({ ok: false, reason: 'empty' })
    const large = watch.capture()
    await tick(); await tick()
    t.capture.paint({ mediaType: 'image/jpeg', bytes: new Uint8Array(5), width: 10, height: 10 })
    expect(await large).toEqual({ ok: false, reason: 'too-large' })
  })
})

import { fail } from '../../../browser-worker/errors'
import type { GuestCaptureHandle, GuestCapturedImage } from './guestHandle'
import type { TrustedGuestRecord, TrustedGuestRegistry } from './registry'

/**
 * Who a watched in-app tab belongs to in its window: one thread, or kept in every thread (`free`).
 * A watch is good only for the owner it was opened under.
 */
export type GuestCaptureOwner = { readonly kind: 'thread'; readonly threadId: string } | { readonly kind: 'free' }

/** Why a capture returned no picture. Every reason is final for that call; the caller may simply try again later. */
export type GuestCaptureDrop =
  /** Another native capture of this guest is still outstanding, including one that timed out and never settled. */
  | 'busy'
  | 'timeout'
  /** The page changed document while the picture was taken. */
  | 'stale-document'
  /** The tab changed owner: this watch has ended. */
  | 'stale-binding'
  /** The tab closed, was unregistered or lost its window binding: this watch has ended. */
  | 'closed'
  | 'empty'
  | 'too-large'
  | 'failed'

export interface GuestCaptureFrame extends GuestCapturedImage {
  /** Counts up per watch, so a consumer can drop an older picture that arrives late. */
  readonly sequence: number
}

export type GuestCaptureResult = { readonly ok: true; readonly frame: GuestCaptureFrame } | { readonly ok: false; readonly reason: GuestCaptureDrop }

export type GuestCaptureEvent =
  /** Pictures taken before this belong to the previous document: clear them. The watch goes on. */
  | { readonly kind: 'document-changed' }
  /** No more pictures under this watch. */
  | { readonly kind: 'ended'; readonly reason: 'owner-changed' | 'closed' | 'released' }

/**
 * Main-process capability over one registered tab, under the owner it was opened for. It never carries the guest's
 * identifiers; a consumer that loses it cannot reach the guest again without the owner's authorization.
 */
export interface GuestCaptureWatch {
  readonly ended: boolean
  capture(): Promise<GuestCaptureResult>
  onEvent(listener: (event: GuestCaptureEvent) => void): () => void
  /** Ends the watch. The last watch of a guest gives back its throttling and window residency. */
  close(): void
}

/** The window's current owner of a registered tab, with a generation that changes on every owner change. */
export interface GuestCaptureBinding {
  current(uiTabId: string): { readonly owner: GuestCaptureOwner; readonly generation: number } | null
}

export interface GuestCaptureServiceOptions {
  readonly registry: TrustedGuestRegistry
  readonly binding: GuestCaptureBinding
  /** How long one native capture may take before its picture is dropped. */
  readonly timeoutMs?: number
  readonly maxWidth?: number
  readonly maxHeight?: number
  /** JPEG quality, 1-100. */
  readonly quality?: number
  readonly maxBytes?: number
  /** How long a capture waits for the window to mark the tab resident before it captures anyway. */
  readonly residencyWaitMs?: number
}

export const GUEST_CAPTURE_DEFAULTS = { timeoutMs: 3_000, maxWidth: 1280, maxHeight: 1280, quality: 75, maxBytes: 2 * 1024 * 1024, residencyWaitMs: 1_000 } as const

interface GuestDemand {
  readonly record: TrustedGuestRecord
  readonly handle: GuestCaptureHandle
  readonly watches: Set<Watch>
  readonly previousThrottling: boolean | undefined
  readonly residency: Promise<() => Promise<void>>
  readonly stopDocument: () => void
  documentGeneration: number
  /** A capture call is between its checks; a second one is busy. */
  reserved: boolean
}

interface Watch extends GuestCaptureWatch {
  readonly record: TrustedGuestRecord
  readonly owner: GuestCaptureOwner
  readonly generation: number
  end(reason: 'owner-changed' | 'closed' | 'released'): void
  emit(event: GuestCaptureEvent): void
}

function sameOwner(a: GuestCaptureOwner, b: GuestCaptureOwner): boolean {
  return a.kind === b.kind && (a.kind === 'free' || (b.kind === 'thread' && a.threadId === b.threadId))
}

const delay = (ms: number) => new Promise<'timeout'>((resolve) => { setTimeout(() => resolve('timeout'), ms).unref?.() })

/**
 * Pictures of registered in-app tabs for a preview, taken by the owning main process with the guest's native
 * capture. Never uses or detaches the agent's debugger. While any watch of a guest is open, the guest is kept painted
 * (no background throttling, and the window keeps its tab resident); the last watch puts both back.
 *
 * Every picture is checked against the exact registration, its owner binding and its document both before and after
 * the native capture, and is dropped when any of them changed.
 */
export class GuestCaptureService {
  private readonly demands = new Map<TrustedGuestRecord, GuestDemand>()
  /** The native capture still outstanding per guest, also after its caller timed out or every watch ended. */
  private readonly native = new WeakMap<TrustedGuestRecord, Promise<void>>()
  private readonly stopRevoked: () => void
  private readonly limits: Required<Omit<GuestCaptureServiceOptions, 'registry' | 'binding'>>
  private disposed = false

  constructor(private readonly options: GuestCaptureServiceOptions) {
    this.limits = {
      timeoutMs: options.timeoutMs ?? GUEST_CAPTURE_DEFAULTS.timeoutMs,
      maxWidth: options.maxWidth ?? GUEST_CAPTURE_DEFAULTS.maxWidth,
      maxHeight: options.maxHeight ?? GUEST_CAPTURE_DEFAULTS.maxHeight,
      quality: options.quality ?? GUEST_CAPTURE_DEFAULTS.quality,
      maxBytes: options.maxBytes ?? GUEST_CAPTURE_DEFAULTS.maxBytes,
      residencyWaitMs: options.residencyWaitMs ?? GUEST_CAPTURE_DEFAULTS.residencyWaitMs
    }
    this.stopRevoked = options.registry.onRevoked((record) => this.endRecord(record, 'closed'))
  }

  /** Opens a watch on a registered tab, only under its current owner. */
  watch(input: { uiTabId: string; owner: GuestCaptureOwner }): GuestCaptureWatch {
    if (this.disposed) fail('session_closed', 'Browser capture is stopped')
    const record = this.options.registry.lookup(input.uiTabId)
    const bound = this.options.binding.current(input.uiTabId)
    if (!record || !bound || record.guest.isDestroyed() || record.owner.isDestroyed()) fail('session_closed', 'In-app tab is not registered')
    if (!sameOwner(bound.owner, input.owner)) fail('policy_denied', 'In-app tab belongs to another owner')
    const handle = record.guest.capture
    if (!handle) fail('unsupported', 'In-app tab cannot be captured')
    const demand = this.demands.get(record) ?? this.startDemand(record, handle)
    const watch = this.createWatch(record, input.owner, bound.generation, demand)
    demand.watches.add(watch)
    return watch
  }

  /**
   * The window is about to change this tab's owner. Called synchronously before anyone else hears of the change, so
   * no picture taken under the old owner is returned afterwards, even when the page and guest stay the same.
   */
  ownerChanged(uiTabId: string): void {
    for (const [record, demand] of [...this.demands]) {
      if (record.uiTabId !== uiTabId) continue
      for (const watch of [...demand.watches]) watch.end('owner-changed')
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopRevoked()
    for (const record of [...this.demands.keys()]) this.endRecord(record, 'closed')
  }

  private startDemand(record: TrustedGuestRecord, handle: GuestCaptureHandle): GuestDemand {
    let previousThrottling: boolean | undefined
    try {
      previousThrottling = handle.getBackgroundThrottling()
      handle.setBackgroundThrottling(false)
    } catch { previousThrottling = undefined }
    const residency = handle.holdResidency().catch(() => async () => {})
    const demand: GuestDemand = {
      record, handle, watches: new Set(), previousThrottling, residency, documentGeneration: 0, reserved: false,
      stopDocument: () => {}
    }
    const stop = handle.onDocumentChanged(() => {
      demand.documentGeneration += 1
      for (const watch of [...demand.watches]) watch.emit({ kind: 'document-changed' })
    })
    ;(demand as { stopDocument: () => void }).stopDocument = stop
    this.demands.set(record, demand)
    return demand
  }

  private stopDemand(demand: GuestDemand): void {
    if (this.demands.get(demand.record) !== demand) return
    this.demands.delete(demand.record)
    try { demand.stopDocument() } catch { /* already gone */ }
    if (demand.previousThrottling !== undefined && !demand.record.guest.isDestroyed()) {
      try { demand.handle.setBackgroundThrottling(demand.previousThrottling) } catch { /* already gone */ }
    }
    void demand.residency.then((release) => release()).catch(() => { /* the window is gone */ })
  }

  private endRecord(record: TrustedGuestRecord, reason: 'closed'): void {
    const demand = this.demands.get(record)
    if (!demand) return
    for (const watch of [...demand.watches]) watch.end(reason)
  }

  private createWatch(record: TrustedGuestRecord, owner: GuestCaptureOwner, generation: number, demand: GuestDemand): Watch {
    const listeners = new Set<(event: GuestCaptureEvent) => void>()
    let endedBy: 'owner-changed' | 'closed' | 'released' | null = null
    let sequence = 0
    /** Settles when the watch ends, so a capture in flight returns then instead of waiting for the native picture. */
    let markEnded!: () => void
    const endedSignal = new Promise<'ended'>((resolve) => { markEnded = () => resolve('ended') })
    const service = this
    const emit = (event: GuestCaptureEvent) => {
      for (const listener of [...listeners]) {
        try { listener(event) } catch { /* listener isolation */ }
      }
    }
    const endedReason = (): GuestCaptureDrop => endedBy === 'owner-changed' ? 'stale-binding' : 'closed'
    /** Whether this exact registration, owner and document still hold; ends the watch when the binding went away. */
    const verify = async (documentGeneration: number): Promise<GuestCaptureDrop | null> => {
      if (endedBy) return endedReason()
      const bound = service.options.binding.current(record.uiTabId)
      if (!bound) { watch.end('closed'); return 'closed' }
      if (bound.generation !== generation || !sameOwner(bound.owner, owner)) { watch.end('owner-changed'); return 'stale-binding' }
      if (!(await service.options.registry.isCurrent(record))) { watch.end('closed'); return 'closed' }
      if (endedBy) return endedReason()
      const again = service.options.binding.current(record.uiTabId)
      if (!again || again.generation !== generation) { watch.end(again ? 'owner-changed' : 'closed'); return endedReason() }
      if (demand.documentGeneration !== documentGeneration) return 'stale-document'
      return null
    }
    const watch: Watch = {
      record, owner, generation,
      get ended() { return endedBy !== null },
      emit,
      onEvent(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      end(reason) {
        if (endedBy) return
        endedBy = reason
        markEnded()
        demand.watches.delete(watch)
        if (demand.watches.size === 0) service.stopDemand(demand)
        emit({ kind: 'ended', reason })
        listeners.clear()
      },
      close() { watch.end('released') },
      async capture(): Promise<GuestCaptureResult> {
        if (endedBy) return { ok: false, reason: endedReason() }
        // One native capture per guest: a capture that timed out and never settled keeps the guest busy.
        if (demand.reserved || service.native.has(record)) return { ok: false, reason: 'busy' }
        demand.reserved = true
        try {
          const documentGeneration = demand.documentGeneration
          const before = await verify(documentGeneration)
          if (before) return { ok: false, reason: before }
          await Promise.race([demand.residency, delay(service.limits.residencyWaitMs), endedSignal])
          const again = await verify(documentGeneration)
          if (again) return { ok: false, reason: again }
          let native: Promise<GuestCapturedImage | null>
          try {
            native = demand.handle.captureHidden({ maxWidth: service.limits.maxWidth, maxHeight: service.limits.maxHeight, quality: service.limits.quality })
          } catch {
            return { ok: false, reason: 'failed' }
          }
          const tracked = native.then(() => undefined, () => undefined)
          service.native.set(record, tracked)
          void tracked.then(() => { if (service.native.get(record) === tracked) service.native.delete(record) })
          let image: GuestCapturedImage | null | 'timeout' | 'ended'
          try {
            image = await Promise.race([native, delay(service.limits.timeoutMs), endedSignal])
          } catch {
            // A tab that closed, moved or navigated also fails its capture natively: report that, not the failure.
            // The first capture after a hidden navigation fails once while the new document's surface starts.
            return { ok: false, reason: (await verify(documentGeneration)) ?? 'failed' }
          }
          // Either way the native capture stays outstanding (the guest is busy) until it settles; its picture is unused.
          if (image === 'ended') return { ok: false, reason: endedReason() }
          if (image === 'timeout') return { ok: false, reason: 'timeout' }
          const after = await verify(documentGeneration)
          if (after) return { ok: false, reason: after }
          if (!image || image.bytes.byteLength === 0 || !(image.width > 0) || !(image.height > 0)) return { ok: false, reason: 'empty' }
          if (image.bytes.byteLength > service.limits.maxBytes || image.width > service.limits.maxWidth || image.height > service.limits.maxHeight) {
            return { ok: false, reason: 'too-large' }
          }
          sequence += 1
          return { ok: true, frame: { mediaType: image.mediaType, bytes: image.bytes, width: image.width, height: image.height, sequence } }
        } finally {
          demand.reserved = false
        }
      }
    }
    return watch
  }
}

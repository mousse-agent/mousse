import { dispatchDelegation, type DelegationSource } from './delegation'
import type { AbilityPorts } from './abilities'
import { revisionFromValue } from '../../integrations/revision'
import { isDeepStrictEqual } from 'node:util'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

type Verified = Awaited<ReturnType<DelegationSource['verified']>>
type Wake = { groupId: string; requestId: string }
type Binding = {
  ports: AbilityPorts
  open(value: unknown, signal: AbortSignal): Promise<Verified>
  close?(): Promise<void>
}
type Resolve = (wake: Wake, signal: AbortSignal) => Promise<Binding | undefined>

/** A native wake is a routing hint, never a grant. Keep its handle inside the
 * originating client connection and consume it only after resolving local tools. */
export class DelegationWakes {
  private readonly active = new Map<string, { groupId: string; stop: AbortController }>()
  private resolve?: Resolve

  constructor(private readonly profileId: string) {}

  bind(resolve: Resolve) {
    if (this.resolve) throw new Error('Group worker already bound')
    this.resolve = resolve
    return () => {
      if (this.resolve !== resolve) return
      this.resolve = undefined
      this.invalidate()
    }
  }

  invalidate(groupId?: string) {
    for (const job of this.active.values()) {
      if (groupId === undefined || job.groupId === groupId) job.stop.abort()
    }
  }

  accept(frame: Record<string, unknown>, take: (id: string, signal: AbortSignal) => Promise<unknown>,
    current: () => boolean) {
    const { groupId, requestId, wakeId } = frame
    const token = /^[0-9a-f]{32}$/
    if (frame.ev !== 'groups.wake' || Object.keys(frame).length !== 4 ||
        typeof groupId !== 'string' || !/^[0-9a-f]{32}$/.test(groupId) ||
        typeof requestId !== 'string' || !token.test(requestId) ||
        typeof wakeId !== 'string' || !token.test(wakeId)) return false
    const resolve = this.resolve
    if (!resolve || this.active.has(wakeId)) return true
    const stop = new AbortController()
    this.active.set(wakeId, { groupId, stop })
    let acquired: Binding | undefined
    let expires = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const run = async () => {
      if (stop.signal.aborted || !current()) return
      const binding = await resolve({ groupId, requestId }, stop.signal)
      acquired = binding
      if (!binding || stop.signal.aborted || !current()) return
      const ports: AbilityPorts = {
        ...binding.ports,
        active: (profile, group) => !stop.signal.aborted && (!expires || Date.now() < expires) &&
          current() && binding.ports.active(profile, group)
      }
      if (ports.profileId !== this.profileId || ports.groupId !== groupId) return
      let used = false
      await dispatchDelegation(ports, {
        verified: async (profile, group, request, signal) => {
          if (used || signal.aborted || profile !== this.profileId || group !== groupId ||
              request !== requestId || !ports.active(profile, group)) return
          used = true
          const value = await take(wakeId, signal)
          if (signal.aborted || !ports.active(profile, group) || !record(value) ||
              value.groupId !== group || value.requestId !== request || value.wakeId !== wakeId ||
              Object.keys(value).length !== 8 || !record(value.signed) || !record(value.selection) ||
              !record(value.snapshot) || !Array.isArray(value.confirmations) ||
              typeof value.expires !== 'number' || !Number.isSafeInteger(value.expires)) return
          expires = value.expires
          const remaining = expires - Date.now()
          if (remaining <= 0 || remaining > 2_147_483_647) return
          timer = setTimeout(() => stop.abort(), remaining)
          const { signed, selection } = value
          if (selection.isolatedProfileId !== ports.isolatedProfileId || ports.isolatedProfileId === profile ||
              !ports.isolatedProfileId || !record(signed.call) || selection.resourceId !== signed.call.resource ||
              typeof selection.installationId !== 'string' || !selection.installationId ||
              typeof selection.digest !== 'string' || !/^[a-f0-9]{64}$/.test(selection.digest)) return
          const job = await binding.open(structuredClone(value), signal)
          if (!job || job.lifetime.aborted || signal.aborted || !ports.active(profile, group)) return
          // Only the local profile and the independently verified installation may
          // be added to the signed step. Never substitute a later step or tool.
          const expected = signed.kind === 'run'
            ? { ...signed, profileId: profile, isolatedProfileId: selection.isolatedProfileId }
            : { ...signed, profileId: profile }
          if (!isDeepStrictEqual(job.signed, expected)) return
          if (job.signed.kind === 'run') {
            const { call, fence } = job.signed
            const pin = ports.bindings.selected(fence, call.ability, call.resource)
            if (!pin || pin.profileId !== selection.isolatedProfileId || pin.kind !== call.ability ||
                pin.installationId !== selection.installationId || revisionFromValue(pin) !== selection.digest) return
          }
          return job
        }
      }, requestId, stop.signal)
    }
    // Do not re-enter the native pipe while it is still parsing an event batch.
    void Promise.resolve().then(run).finally(async () => {
      clearTimeout(timer)
      stop.abort()
      try {
        await acquired?.close?.()
      } finally {
        this.active.delete(wakeId)
      }
    }).catch(() => {
      // Only the verified journal can resolve an uncertain action. Never replay it here.
    })
    return true
  }
}

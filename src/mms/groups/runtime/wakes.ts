import { dispatchDelegation, type DelegationSource } from './delegation'
import type { AbilityPorts } from './abilities'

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
    const token = /^[A-Za-z0-9_:.-]{1,128}$/
    if (frame.ev !== 'groups.wake' || Object.keys(frame).length !== 4 ||
        typeof groupId !== 'string' || !/^[0-9a-f]{32}$/.test(groupId) ||
        typeof requestId !== 'string' || !token.test(requestId) ||
        typeof wakeId !== 'string' || !token.test(wakeId)) return false
    const resolve = this.resolve
    if (!resolve || this.active.has(wakeId)) return true
    const stop = new AbortController()
    this.active.set(wakeId, { groupId, stop })
    let acquired: Binding | undefined
    const run = async () => {
      if (stop.signal.aborted || !current()) return
      const binding = await resolve({ groupId, requestId }, stop.signal)
      acquired = binding
      if (!binding || stop.signal.aborted || !current()) return
      const ports: AbilityPorts = {
        ...binding.ports,
        active: (profile, group) => !stop.signal.aborted && current() && binding.ports.active(profile, group)
      }
      if (ports.profileId !== this.profileId || ports.groupId !== groupId) return
      let used = false
      await dispatchDelegation(ports, {
        verified: async (profile, group, request, signal) => {
          if (used || signal.aborted || profile !== this.profileId || group !== groupId ||
              request !== requestId || !ports.active(profile, group)) return
          used = true
          const value = await take(wakeId, signal)
          if (signal.aborted || !ports.active(profile, group)) return
          return binding.open(value, signal)
        }
      }, requestId, stop.signal)
    }
    // Do not re-enter the native pipe while it is still parsing an event batch.
    void Promise.resolve().then(run).finally(async () => {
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

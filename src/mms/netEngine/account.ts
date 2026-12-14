import { randomUUID } from 'node:crypto'
import type { NetEngineAccount, NetEngineAccountPhone } from '../../shared/netEngine/local'
import type { EngineHelper } from './helper/connections'

type Json = Record<string, unknown>

const STATES = new Set<NetEngineAccount['state']>(['off', 'signed_out', 'unsupported', 'active', 'key_changed', 'error'])

/** Helper events after which what a phone's row says may have changed. */
const READ_AGAIN = new Set(['account', 'conn.up', 'conn.down', 'grant.closed'])

/** A phone that joined the account while this computer watched: one "a phone joined" notice each. */
export interface AccountJoin {
  /** Unique per join, so the notice is told once. */
  id: string
  identity: string
  platform: string
  /** Unix ms. */
  at: number
}

/**
 * The phone memberships already announced, kept across restarts: the helper keeps account grants in memory only, so
 * after it restarts every phone on the list "joins" again, and that is not news. A membership is a phone's identity
 * and its endpoint on the account: a phone that leaves and links again gets a new endpoint, so it is news again.
 */
export interface AccountSeen {
  has(key: string): boolean
  add(key: string): void
}

/** At most this many memberships are remembered; the oldest go first. */
const SEEN_MAX = 1024

/** An in-memory {@link AccountSeen}, for a run with nowhere to keep it. */
export function memorySeen(): AccountSeen {
  const seen = new Set<string>()
  return {
    has: (key) => seen.has(key),
    add: (key) => {
      seen.add(key)
      for (const old of seen) {
        if (seen.size <= SEEN_MAX) break
        seen.delete(old)
      }
    }
  }
}

/**
 * An {@link AccountSeen} kept in a JSON file (`{ seen: [key…] }`), read once when first asked. A file that can't be
 * read starts empty; one that can't be written keeps the set for this run.
 */
export function fileSeen(
  path: () => string,
  io: { read: (path: string) => string; write: (path: string, value: unknown) => void }
): AccountSeen {
  let seen: AccountSeen | undefined
  let keys: string[] = []
  const load = (): AccountSeen => {
    if (seen) return seen
    seen = memorySeen()
    try {
      const value = JSON.parse(io.read(path())) as { seen?: unknown }
      for (const key of Array.isArray(value?.seen) ? value.seen : []) if (typeof key === 'string') seen.add(key)
      keys = (Array.isArray(value?.seen) ? value.seen : []).filter((key): key is string => typeof key === 'string')
    } catch {
      // None yet.
    }
    return seen
  }
  return {
    has: (key) => load().has(key),
    add: (key) => {
      if (load().has(key)) return
      load().add(key)
      keys = [...keys, key].slice(-SEEN_MAX)
      try {
        io.write(path(), { seen: keys })
      } catch {
        // Kept for this run.
      }
    }
  }
}

/** How often the lists are read again while attached: the helper says nothing when a round with Plus fails. */
export const ACCOUNT_REREAD_MS = 60_000

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const obj = (value: unknown): Json | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined

/**
 * Phones on this computer's Mousse Plus account (mousse-net docs/account-trust-design.md §8): a phone signed in to
 * the same account gets in with no pairing. The helper keeps the list and the grants; this reads `account.status`,
 * `account.devices` and `grants.list` (for connected and paired) when the helper says hello and after the events that
 * change them, so `netEngine.status` answers at once. A phone that joins is kept for the notice.
 */
export class EngineAccount {
  private helper?: EngineHelper
  private off?: () => void
  private state?: { state: NetEngineAccount['state']; notAfter?: number; why?: string }
  private members: Array<{ identity: string; platform: string; endpoint: string }> = []
  private grants = new Map<string, { name?: string; connected: boolean; paired: boolean }>()
  private joined: AccountJoin[] = []
  /** The read under way and the helper it reads, with whether another was asked for meanwhile. */
  private reading?: { helper: EngineHelper; again: boolean; done: Promise<void> }
  private timer?: ReturnType<typeof setInterval>

  constructor(
    private readonly changed: () => void,
    private readonly seen: AccountSeen = memorySeen()
  ) {}

  /** A helper said hello: nothing the last one said stands. A helper without account access is asked nothing. */
  attach(helper: EngineHelper): void {
    this.off?.()
    this.off = undefined
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.helper = helper
    this.state = undefined
    this.members = []
    this.grants = new Map()
    if (!helper.has('account-access')) return
    this.off = helper.onEvent((event) => this.event(helper, event))
    this.timer = setInterval(() => void this.read(helper), ACCOUNT_REREAD_MS)
    this.timer.unref?.()
    void this.read(helper)
  }

  /** The helper is gone: stop reading. */
  detach(): void {
    this.off?.()
    this.off = undefined
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.helper = undefined
    this.state = undefined
    this.members = []
    this.grants = new Map()
  }

  /** What `netEngine.status.account` carries; nothing while account access is off or unknown. */
  view(): NetEngineAccount | undefined {
    const s = this.state
    if (!s || s.state === 'off') return undefined
    const joinedAt = new Map(this.joined.map((join) => [join.identity, join.at]))
    const phones: NetEngineAccountPhone[] = this.members.map((member) => {
      const grant = this.grants.get(member.identity)
      const at = joinedAt.get(member.identity)
      return {
        identity: member.identity,
        platform: member.platform,
        ...(grant?.name ? { name: grant.name } : {}),
        connected: grant?.connected ?? false,
        paired: grant?.paired ?? false,
        ...(at !== undefined ? { joinedAt: at } : {})
      }
    })
    return {
      state: s.state,
      ...(s.notAfter !== undefined ? { notAfter: s.notAfter } : {}),
      ...(s.why ? { why: s.why } : {}),
      phones
    }
  }

  /** The phones that joined while this computer watched, newest last: each gets one notice. */
  joins(): AccountJoin[] {
    return [...this.joined]
  }

  private event(helper: EngineHelper, event: Json): void {
    if (this.helper !== helper) return
    const ev = str(event.ev)
    // `account.joined` only starts a read: a join is found in the list itself (`announce`), so one the helper said
    // before this window listened is not missed.
    if (ev && (ev === 'account.joined' || READ_AGAIN.has(ev))) void this.read(helper)
  }

  /**
   * Reads the three lists: one read at a time per helper, and one more after it when asked again meanwhile. A read
   * for a helper that replaced the one being read starts at once; the old one's result is dropped.
   */
  private read(helper: EngineHelper): Promise<void> {
    if (this.helper !== helper) return Promise.resolve()
    if (this.reading?.helper === helper) {
      this.reading.again = true
      return this.reading.done
    }
    const reading: { helper: EngineHelper; again: boolean; done: Promise<void> } = {
      helper,
      again: false,
      done: Promise.resolve()
    }
    reading.done = (async () => {
      do {
        reading.again = false
        await this.readOnce(helper)
      } while (reading.again && this.helper === helper)
    })().finally(() => {
      if (this.reading === reading) this.reading = undefined
    })
    this.reading = reading
    return reading.done
  }

  /**
   * A phone membership on a current list that was never announced joined: one notice each. Only a list the helper
   * says is in force counts, and nothing is ever forgotten here, so a list read between two answers can't repeat one.
   */
  private announce(): void {
    if (this.state?.state !== 'active') return
    let joined = false
    for (const member of this.members) {
      const key = `${member.identity}:${member.endpoint}`
      if (this.seen.has(key)) continue
      this.seen.add(key)
      this.joined.push({ id: randomUUID(), identity: member.identity, platform: member.platform, at: Date.now() })
      joined = true
    }
    // At most a few per account; the newest are enough for the notice and the rows' "New".
    if (joined && this.joined.length > 64) this.joined = this.joined.slice(-64)
  }

  private async readOnce(helper: EngineHelper): Promise<void> {
    const [status, devices, grants] = await Promise.all([
      helper.request('account.status').catch(() => undefined),
      helper.request('account.devices').catch(() => undefined),
      helper.request('grants.list').catch(() => undefined)
    ])
    if (this.helper !== helper) return
    if (status) {
      const state = str(status.state) as NetEngineAccount['state'] | undefined
      this.state = state && STATES.has(state)
        ? {
            state,
            ...(typeof status.notAfter === 'number' ? { notAfter: status.notAfter } : {}),
            ...(str(status.why) ? { why: str(status.why) } : {})
          }
        : this.state
    }
    if (devices) {
      this.members = (Array.isArray(devices.members) ? devices.members : []).flatMap((m) => {
        const member = obj(m)
        const identity = str(member?.identity)
        // Other computers on the account stay on pairing (P6): only client apps get in this way.
        if (!member || !identity || member.kind !== 'client') return []
        return [{ identity, platform: str(member.platform) ?? '', endpoint: str(member.endpoint) ?? '' }]
      })
      this.announce()
    }
    if (grants) {
      const byIdentity = new Map<string, { name?: string; connected: boolean; paired: boolean }>()
      for (const g of Array.isArray(grants.grants) ? grants.grants : []) {
        const grant = obj(g)
        const identity = str(grant?.identity)
        if (!grant || !identity) continue
        const held = byIdentity.get(identity) ?? { connected: false, paired: false }
        const name = str(grant.name)
        byIdentity.set(identity, {
          ...(held.name || name ? { name: held.name || name } : {}),
          connected: held.connected || (typeof grant.connections === 'number' && grant.connections > 0),
          paired: held.paired || grant.source === 'paired' || grant.source === undefined
        })
      }
      this.grants = byIdentity
    }
    this.changed()
  }
}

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
  private members: Array<{ identity: string; platform: string }> = []
  private grants = new Map<string, { name?: string; connected: boolean; paired: boolean }>()
  private joined: AccountJoin[] = []
  private reading?: Promise<void>
  private again = false

  constructor(private readonly changed: () => void) {}

  /** A helper said hello: nothing the last one said stands. A helper without account access is asked nothing. */
  attach(helper: EngineHelper): void {
    this.off?.()
    this.off = undefined
    this.helper = helper
    this.state = undefined
    this.members = []
    this.grants = new Map()
    if (!helper.has('account-access')) return
    this.off = helper.onEvent((event) => this.event(helper, event))
    void this.read(helper)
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
    if (ev === 'account.joined') {
      const identity = str(event.identity)
      // One notice per phone per run: a repeat of the same join (a list read twice) is not a new phone.
      if (identity && !this.joined.some((join) => join.identity === identity)) {
        this.joined.push({ id: randomUUID(), identity, platform: str(event.platform) ?? '', at: Date.now() })
        this.changed()
      }
      void this.read(helper)
      return
    }
    if (ev && READ_AGAIN.has(ev)) void this.read(helper)
  }

  /** Reads the three lists; one read at a time, and one more after it when asked again meanwhile. */
  private read(helper: EngineHelper): Promise<void> {
    if (this.reading) {
      this.again = true
      return this.reading
    }
    this.reading = (async () => {
      do {
        this.again = false
        await this.readOnce(helper)
      } while (this.again && this.helper === helper)
    })().finally(() => {
      this.reading = undefined
    })
    return this.reading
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
        return [{ identity, platform: str(member.platform) ?? '' }]
      })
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

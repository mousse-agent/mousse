import type { EngineFeature, NetEngineAccount, NetEngineAccountPhone } from '../../shared/netEngine/local'
import { helperCode } from './helper/appChannel'
import type { EngineHelper } from './helper/connections'
import { engineLimits } from './limits'

type Json = Record<string, unknown>

/** The helper feature that says it has account access (its hello's `features`). */
export const ACCOUNT_FEATURE: EngineFeature = 'account-access'

/** What happens when a phone joins this computer's Plus account. Today only a notice; a blocking Allow would add a kind. */
export type AccountPhoneAction = { kind: 'notify' }

/**
 * The one place that decides what a phone new on the account leads to (design §8.3, §14.3: a non-blocking notice,
 * never a prompt). A later Allow would return another action here and be applied in `EngineAccount.joined`.
 */
export function newAccountPhoneAction(_phone: NetEngineAccountPhone): AccountPhoneAction {
  return { kind: 'notify' }
}

const PLATFORM_NAMES = new Map([
  ['android', 'Android phone'],
  ['ios', 'iPhone']
])

/** What a phone's row calls it, from its platform. */
export function accountPhoneName(platform: string): string {
  return PLATFORM_NAMES.get(platform.trim().toLowerCase()) ?? 'Phone'
}

/** The client apps in an `account.devices` reply (`{members: [{identity, kind, platform, endpoint}]}`). */
function clientsOf(reply: Json): Array<{ id: string; platform: string }> {
  const members = Array.isArray(reply.members) ? reply.members : []
  return members.flatMap((m) => {
    const member = m && typeof m === 'object' ? (m as Json) : undefined
    if (!member || member.kind !== 'client' || typeof member.identity !== 'string' || !member.identity) return []
    return [{ id: member.identity, platform: typeof member.platform === 'string' ? member.platform : '' }]
  })
}

/**
 * Phones on this computer's Mousse Plus account (account trust, design §8.2 and §8.3): `account.status` and
 * `account.devices`, read at hello and again on the helper's `account` and `account.joined` events and when Plus
 * links or unlinks. Shown only when the helper advertises `account-access` or says a state other than `off`.
 *
 * A phone counts as new when a read names a client app not seen before in this daemon's life. The first read that
 * finds the account active only learns who is there.
 */
export class EngineAccount {
  private helper?: EngineHelper
  private state?: string
  private phones: NetEngineAccountPhone[] = []
  /** Every client app seen in this daemon's life, with when it joined if it joined while the daemon ran. */
  private known = new Map<string, number | undefined>()
  /** Whether an active read has set the baseline of phones already there. */
  private baselined = false
  private reading?: Promise<void>
  private readAgain = false

  constructor(
    private readonly changed: () => void,
    /** Where a phone that joined is announced (the window turns it into a notice). */
    private readonly notify: (phone: NetEngineAccountPhone) => void = () => undefined
  ) {}

  private off?: () => void

  /** A helper said hello: read its account state, and follow its `account` events. */
  attach(helper: EngineHelper): void {
    this.off?.()
    this.helper = helper
    this.off = helper.onEvent((event) => this.event(event))
    this.state = undefined
    this.phones = []
    void this.readAtHello(helper)
  }

  /** What `netEngine.status` carries. */
  view(): { account?: NetEngineAccount } {
    if (this.state === undefined) return {}
    const supported = this.helper?.features?.().includes(ACCOUNT_FEATURE) === true
    if (!supported && this.state === 'off') return {}
    return { account: { state: this.state, phones: this.phones } }
  }

  /** Phones whose join notice a window already took. */
  private claimed = new Set<string>()

  /**
   * A window asks to show the notice of the phone `id` that joined: the first one asking gets it, so the notice
   * shows in one window. A phone that did not join while this daemon ran has none.
   */
  claimNotice(id: string): { show: boolean } {
    const phone = this.phones.find((item) => item.id === id)
    if (!phone || phone.joinedAt === undefined || this.claimed.has(id)) return { show: false }
    this.claimed.add(id)
    return { show: true }
  }

  private event(event: Json): void {
    if (event.ev === 'account' || event.ev === 'account.joined') void this.reread()
  }

  /** Plus linked or unlinked: the account behind this computer changed. */
  plusLinkChanged(): void {
    void this.reread()
  }

  /** The first read: retried while the helper starts, stopped by `unknown_op` (a helper without account access). */
  private async readAtHello(helper: EngineHelper): Promise<void> {
    const { plusReadTries, plusReadRetryMs } = engineLimits()
    for (let attempt = 1; ; attempt++) {
      try {
        await this.readOnce(helper)
        return
      } catch (error) {
        if (this.helper !== helper || helperCode(error) === 'unknown_op' || attempt >= plusReadTries) return
        await new Promise((resolve) => setTimeout(resolve, plusReadRetryMs))
        if (this.helper !== helper) return
      }
    }
  }

  /** Reads again; reads asked for while one runs share one more read after it. */
  private reread(): Promise<void> {
    if (this.reading) {
      this.readAgain = true
      return this.reading
    }
    const helper = this.helper
    if (!helper) return Promise.resolve()
    this.reading = (async () => {
      try {
        await this.readOnce(helper)
      } catch {
        // Read again on the next event.
      } finally {
        this.reading = undefined
        if (this.readAgain) {
          this.readAgain = false
          void this.reread()
        }
      }
    })()
    return this.reading
  }

  private async readOnce(helper: EngineHelper): Promise<void> {
    const status = await helper.request('account.status')
    if (this.helper !== helper) return
    const state = typeof status.state === 'string' ? status.state : 'off'
    const supported = helper.features?.().includes(ACCOUNT_FEATURE) === true
    const devices = supported || state !== 'off' ? await helper.request('account.devices') : { members: [] }
    if (this.helper !== helper) return
    this.apply(state, clientsOf(devices))
  }

  private apply(state: string, clients: Array<{ id: string; platform: string }>): void {
    const baseline = !this.baselined && state === 'active'
    const joined: NetEngineAccountPhone[] = []
    const now = Date.now()
    for (const client of clients) {
      if (this.known.has(client.id)) continue
      const isNew = this.baselined
      this.known.set(client.id, isNew ? now : undefined)
      if (isNew) joined.push({ id: client.id, name: accountPhoneName(client.platform), platform: client.platform, joinedAt: now })
    }
    if (baseline) this.baselined = true
    this.state = state
    this.phones = clients.map((client) => {
      const joinedAt = this.known.get(client.id)
      return {
        id: client.id,
        name: accountPhoneName(client.platform),
        platform: client.platform,
        ...(joinedAt !== undefined ? { joinedAt } : {})
      }
    })
    for (const phone of joined) this.joined(phone)
    this.changed()
  }

  /** Applies what `newAccountPhoneAction` decided for a phone that joined. */
  private joined(phone: NetEngineAccountPhone): void {
    const action = newAccountPhoneAction(phone)
    switch (action.kind) {
      case 'notify':
        this.notify(phone)
        return
    }
  }
}

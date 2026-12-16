import { NetError } from '../../shared/net'
import { accessPreset, type AccessPresetFields } from '../../shared/net/accessPresets'
import type {
  EngineFeature,
  NetEngineAccount,
  NetEngineAccountApproval,
  NetEngineAccountPhone
} from '../../shared/netEngine/local'
import { helperCode } from './helper/appChannel'
import type { EngineHelper } from './helper/connections'
import { engineLimits } from './limits'

type Json = Record<string, unknown>

/** The helper feature that says it has account access (its hello's `features`). */
export const ACCOUNT_FEATURE: EngineFeature = 'account-access'

/**
 * What happens when a phone joins this computer's Plus account: `ask`, it waits for Allow on the approval card (the
 * helper raises it); `notify`, it was let in without asking (`autoAllow` on) and the window only tells.
 */
export type AccountPhoneAction = { kind: 'ask' } | { kind: 'notify' }

/**
 * The one place that decides what a phone new on the account leads to (account trust §15): the approval card,
 * unless "Let phones on my Plus account in without asking" is on.
 */
export function newAccountPhoneAction(_phone: NetEngineAccountPhone, autoAllow: string | null | undefined): AccountPhoneAction {
  return autoAllow ? { kind: 'notify' } : { kind: 'ask' }
}

/** The request id of an account phone's approval (`account-<identity>-<endpoint>`). */
export const ACCOUNT_REQUEST_PREFIX = 'account-'

/** The key the level picked for the phone `identity` is kept under until its row exists. */
export const accountReservation = (identity: string): string => `account:${identity}`

/** What Remove on an account phone reads as (the helper answers `managed_by_account`). */
export const MANAGED_BY_ACCOUNT_TEXT =
  'This phone is on your Mousse ID account. Remove it from your account in the dashboard.'

/** What `account.unblock` fails with, in plain words. */
const UNBLOCK_TEXT: Record<string, string> = {
  bad_request: "That phone couldn't be unblocked. Try again.",
  store_failed: "Unblocked, but this computer couldn't save it. It may be blocked again after a restart.",
  account_off: 'Phones on your Mousse ID account are off on this computer.'
}

/** What the helper's account answers fail with, in plain words. */
const ANSWER_TEXT: Record<string, string> = {
  stale: 'This phone signed in again. Answer its newer request.',
  no_request: "This phone isn't waiting anymore.",
  bad_request: "That answer didn't go through. Try again.",
  store_failed: "Done, but this computer couldn't save it. It may ask again after a restart.",
  account_off: 'Phones on your Mousse ID account are off on this computer.'
}

/** What turning "Let phones in without asking" on or off fails with, where it differs from an answer. */
export const AUTO_ALLOW_TEXT: Record<string, string> = {
  store_failed: "This computer couldn't save that setting. Try again."
}

/** The level a grant's role gives: `owner` is Full control. */
export function levelOfRole(role: unknown): NetEngineAccountPhone['level'] {
  if (role === 'owner') return 'full'
  if (role === 'work') return 'work'
  if (role === 'view') return 'view'
  return undefined
}

/** The preset a grant's role names: Full control for `owner`, View and chat for an unknown one. */
export const presetOfRole = (role: unknown): 'view' | 'work' | 'full' => levelOfRole(role) ?? 'view'

/** What the account module asks of the rest of the daemon. */
export interface AccountPort {
  /** The grant role a level gives. */
  role(access: AccessPresetFields | undefined): string
  /** Saves the level picked for the phone `identity` before it is let in, under the id its row will take. */
  saveLevel(identity: string, access: AccessPresetFields): void
  /** A phone was let in: its row is written. */
  allowed(): void
  /**
   * Whether "Let phones in without asking" was settled on this computer: turned on by default once, or set by the
   * owner. Until it is, the first active account turns it on at Full control. Absent: never turned on by default.
   */
  autoAllowSettled?(): boolean
  /** Records that the setting is settled, so an owner's Off stays off; whether the record is on disk. */
  settleAutoAllow?(): boolean
}

/**
 * The level "Let phones on my Mousse ID account in without asking" starts at: a phone signed in to the same account
 * gets full access on every computer with no second prompt there (owner, 2026-12-16), as account trust §1 first said.
 */
export const DEFAULT_AUTO_ALLOW: AccessPresetFields = { ...accessPreset('full').fields }

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** An `approval` event (or `account.pending` row) of kind `account`, or undefined. */
function cardOf(value: unknown): NetEngineAccountApproval | undefined {
  const v = value && typeof value === 'object' ? (value as Json) : undefined
  if (!v || typeof v.request !== 'string' || !v.request.startsWith(ACCOUNT_REQUEST_PREFIX)) return undefined
  return {
    kind: 'account',
    request: v.request,
    identity: text(v.identity),
    device: text(v.device),
    name: text(v.name),
    platform: text(v.platform),
    endpoint: text(v.endpoint),
    since: typeof v.since === 'number' ? v.since : 0
  }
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
function clientsOf(reply: Json): Array<{ id: string; platform: string; blocked?: true }> {
  const members = Array.isArray(reply.members) ? reply.members : []
  return members.flatMap((m) => {
    const member = m && typeof m === 'object' ? (m as Json) : undefined
    if (!member || member.kind !== 'client' || typeof member.identity !== 'string' || !member.identity) return []
    return [
      {
        id: member.identity,
        platform: typeof member.platform === 'string' ? member.platform : '',
        // Blocked on this computer, when a helper says so (none does yet: mousse-net 85b9e04 lists no denials).
        ...(member.blocked === true ? { blocked: true as const } : {})
      }
    ]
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
  /** Cards showing: the helper's `approval` events of kind `account`, and ones opened again after Not now. */
  private cards = new Map<string, NetEngineAccountApproval>()
  /** Phones waiting for Allow here (`account.pending`), "Not now" ones included. */
  private waiting: NetEngineAccountApproval[] = []
  /** Allowed phones' roles, by identity (`grants.list` rows of source `account`). */
  private roles = new Map<string, string>()
  /** `account.status`'s `autoAllow`, when it says. */
  private autoAllow?: string | null
  /** Answers on their way, by request: a second window's answer is refused. */
  private answering = new Set<string>()
  /** Phones being unblocked now, by identity. */
  private unblocking = new Set<string>()
  /** Requests `approval.ended` closed in this helper's run: a start's stale pending list never shows them again. */
  private ended = new Set<string>()
  /** A start's cards of waiting phones are still owed: shown by the first `account.pending` read that succeeds. */
  private restoreOwed = false
  /**
   * Cards the helper raised before "without asking" was turned on by default: the helper announces waiting phones
   * as soon as the account is active, ahead of the read that turns it on. Dropped once it is on, shown if it is not.
   */
  private held = new Map<string, NetEngineAccountApproval>()
  /** The default was tried (or is not wanted) with this helper: cards show as they come. */
  private defaultTried = false
  /** Reads of `account.pending` or `grants.list` that failed in a row (their cached answer stands meanwhile). */
  private failedReads = 0
  private retryTimer?: ReturnType<typeof setTimeout>
  private port?: AccountPort

  /** The daemon's side: levels, roles and rows. */
  connect(port: AccountPort): void {
    this.port = port
  }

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
    this.cards = new Map()
    this.waiting = []
    this.roles = new Map()
    this.autoAllow = undefined
    this.ended = new Set()
    this.restoreOwed = true
    this.held = new Map()
    this.defaultTried = false
    this.failedReads = 0
    clearTimeout(this.retryTimer)
    void this.readAtHello(helper)
  }

  /** What `netEngine.status` carries. */
  view(): { account?: NetEngineAccount } {
    if (this.state === undefined) return {}
    const supported = this.helper?.features?.().includes(ACCOUNT_FEATURE) === true
    if (!supported && this.state === 'off') return {}
    return {
      account: { state: this.state, phones: this.phones, ...(this.autoAllow !== undefined ? { autoAllow: this.autoAllow } : {}) }
    }
  }

  /** The account phones' cards showing, for `netEngine.status`'s `approvals`. */
  approvals(): NetEngineAccountApproval[] {
    return [...this.cards.values()]
  }

  /**
   * The owner's answer on a phone's card: `allow` lets it in at `access` (Work on threads when none is given),
   * saving the level first under the id its row will take, as an invitation's Allow does; `not_now` leaves it
   * waiting (it is listed in Phones on your account, with Allow… to open the card again); `block` blocks it here.
   */
  async answer(request: string, choice: 'allow' | 'not_now' | 'block', access?: AccessPresetFields): Promise<void> {
    const helper = this.require()
    const card = this.cards.get(request) ?? this.waiting.find((item) => item.request === request)
    if (!card) throw new NetError('bad_request', ANSWER_TEXT.no_request!, { details: { reason: 'no_request' } })
    if (this.answering.has(request))
      throw new NetError('bad_request', 'Answered already.', { details: { reason: 'answered' } })
    this.answering.add(request)
    try {
      let fields: Json
      if (choice === 'allow') {
        const role = this.port?.role(access) ?? 'work'
        if (access) this.port?.saveLevel(card.identity, access)
        fields = { request, yes: true, role }
      } else fields = choice === 'block' ? { request, yes: false, deny: true } : { request, yes: false }
      try {
        await helper.request('approval.answer', fields)
      } catch (error) {
        const code = helperCode(error)
        // Gone for good: its card goes. Done but not saved: it goes too, and the owner is told.
        if (code === 'stale' || code === 'no_request' || code === 'store_failed') this.cards.delete(request)
        this.changed()
        void this.reread()
        throw accountError(error)
      }
      this.cards.delete(request)
      if (choice === 'allow') this.port?.allowed()
      this.changed()
      void this.reread()
    } finally {
      this.answering.delete(request)
    }
  }

  /** Whether `identity` holds a grant from the account (an allowed phone), as the last read said. */
  isAccountGrant(identity: string): boolean {
    return this.roles.has(identity) || this.roles.has(identity.toLowerCase())
  }

  /**
   * Unblock on a blocked phone's row (`account.unblock {identity}`, mousse-net 8b5b93a): the helper lifts this
   * computer's block, and a phone on the account waits for Allow again at once (its new card comes as an `approval`
   * event). The account is read again before this resolves, so the row says Waiting for Allow, not Blocked. A second
   * Unblock for the same phone while one runs is refused here.
   */
  async unblock(identity: string): Promise<void> {
    const helper = this.require()
    if (this.unblocking.has(identity))
      throw new NetError('bad_request', 'Unblocking already.', { details: { reason: 'answered' } })
    this.unblocking.add(identity)
    try {
      try {
        await helper.request('account.unblock', { identity })
      } catch (error) {
        const code = helperCode(error)
        const words = code ? UNBLOCK_TEXT[code] : undefined
        // Lifted but not saved: the row shows what the helper says now.
        if (code === 'store_failed') await this.refresh()
        if (!words) throw error instanceof NetError ? error : new NetError('internal', "That didn't go through.")
        throw new NetError(code === 'store_failed' ? 'internal' : 'bad_request', words, { details: { reason: code } })
      }
      await this.refresh()
    } finally {
      this.unblocking.delete(identity)
    }
  }

  /** Allow… on a waiting phone's row: its card shows again. */
  reopen(request: string): void {
    const card = this.waiting.find((item) => item.request === request)
    if (!card) throw new NetError('bad_request', ANSWER_TEXT.no_request!, { details: { reason: 'no_request' } })
    this.cards.set(request, { ...card, opened: Date.now() })
    this.changed()
  }

  /**
   * "Let phones on my Plus account in without asking": on with the level every account phone then gets here, off
   * with null (ask for each, the default).
   */
  async setAutoAllow(access: AccessPresetFields | null): Promise<void> {
    const helper = this.require()
    const role = access ? (this.port?.role(access) ?? 'work') : null
    // The owner's own choice, before it is sent: a default never goes out behind it, and never after it. A choice
    // whose record can't be saved is refused: after a restart the default would undo it.
    if (this.port?.settleAutoAllow?.() === false)
      throw new NetError('internal', AUTO_ALLOW_TEXT.store_failed!, { details: { reason: 'store_failed' } })
    try {
      const reply = await helper.request('account.auto_allow', { role })
      this.autoAllow = typeof reply.autoAllow === 'string' ? reply.autoAllow : null
    } catch (error) {
      // Account access is off here: no setting to show.
      if (helperCode(error) === 'account_off') this.autoAllow = undefined
      this.changed()
      throw accountError(error, AUTO_ALLOW_TEXT)
    }
    this.changed()
    void this.reread()
  }

  private require(): EngineHelper {
    if (!this.helper) throw new NetError('peer_offline', 'The networking helper is not running.')
    return this.helper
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
    // A grant's role changed or it closed: an allowed phone's level is read from `grants.list`, so it is read again
    // now, not at the account's next list (seconds later).
    if (event.ev === 'account' || event.ev === 'account.joined' || event.ev === 'grant.role_changed' || event.ev === 'grant.closed')
      void this.reread()
    if (event.kind !== 'account') return
    if (event.ev === 'approval') {
      const card = cardOf(event)
      if (!card) return
      this.ended.delete(card.request)
      if (this.holdsCards()) this.held.set(card.request, card)
      else this.cards.set(card.request, card)
      this.changed()
      void this.reread()
    } else if (event.ev === 'approval.ended' && typeof event.request === 'string') {
      // allowed, denied, not_now or left: the card goes; a phone still waiting shows on its row.
      this.cards.delete(event.request)
      this.held.delete(event.request)
      this.ended.add(event.request)
      this.changed()
      void this.reread()
    }
  }

  /** Reads the account again now (a level just set here): resolves once the read that follows has run. */
  async refresh(): Promise<void> {
    await this.reread()
    if (this.reading) await this.reading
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
    const reading = supported || state !== 'off'
    const devices = reading ? await helper.request('account.devices') : { members: [] }
    // Waiting phones and allowed ones' levels. A helper from before Allow has neither (`unknown_op`); any other
    // failure keeps what the last read said, and the read is tried again.
    let failed = false
    const optional = async (op: string): Promise<Json | undefined> => {
      if (!reading) return {}
      try {
        return await helper.request(op)
      } catch (error) {
        if (helperCode(error) === 'unknown_op') return {}
        failed = true
        return undefined
      }
    }
    const pending = await optional('account.pending')
    const grants = await optional('grants.list')
    if (this.helper !== helper) return
    this.autoAllow = 'autoAllow' in status ? (typeof status.autoAllow === 'string' ? status.autoAllow : null) : undefined
    if (reading && state === 'active') {
      const on = await this.defaultAutoAllow(helper)
      if (this.helper !== helper) return
      this.settleHeld(on)
      // Turned on just now: the phones it let in are read as allowed, never told as waiting.
      if (on) return this.readOnce(helper)
    } else if (this.autoAllow === undefined) this.settleHeld(false)
    if (pending) {
      this.waiting = (Array.isArray(pending.pending) ? pending.pending : []).flatMap((item) => cardOf(item) ?? [])
      // A start shows the card of every phone still waiting, "Not now" ones included (§8.2), once a pending read
      // succeeds (the first, or a retry after it failed); never one `approval.ended` closed meanwhile.
      if (this.restoreOwed && reading) {
        this.restoreOwed = false
        for (const card of this.waiting)
          if (!this.cards.has(card.request) && !this.ended.has(card.request)) this.cards.set(card.request, card)
      }
    }
    if (grants) {
      this.roles = new Map()
      for (const grant of Array.isArray(grants.grants) ? grants.grants : [])
        if (grant && grant.source === 'account' && typeof grant.identity === 'string')
          this.roles.set(grant.identity, String(grant.role))
    }
    this.apply(state, clientsOf(devices))
    this.retryLater(helper, failed)
  }

  /**
   * "Let phones in without asking" starts on, at Full control: the first time this computer's account is active and
   * the setting was never settled here, it is turned on, so a phone signed in to the same account gets in with no
   * card. An owner who turns it off later keeps it off. Says whether it was turned on now; a failure is tried again
   * at the next read.
   */
  private async defaultAutoAllow(helper: EngineHelper): Promise<boolean> {
    const port = this.port
    // A helper that does not say the setting has none to turn on.
    if (!port?.autoAllowSettled || this.autoAllow === undefined || port.autoAllowSettled()) return false
    // On already (set by the owner before): it stands. Not recorded as settled: a read can show a setting the helper
    // holds but could not save, and after a restart it is off again and the default is still owed.
    if (this.autoAllow !== null) return false
    try {
      const reply = await helper.request('account.auto_allow', { role: port.role(DEFAULT_AUTO_ALLOW) })
      port.settleAutoAllow?.()
      this.autoAllow = typeof reply.autoAllow === 'string' ? reply.autoAllow : null
      return this.helper === helper
    } catch {
      return false
    }
  }

  /** Whether a card that comes now waits for the default: it is wanted here and not tried yet with this helper. */
  private holdsCards(): boolean {
    return !!this.port?.autoAllowSettled && !this.defaultTried && !this.port.autoAllowSettled()
  }

  /** The default was tried: the held cards go if it let their phones in (`on`), and show if not. */
  private settleHeld(on: boolean): void {
    this.defaultTried = true
    if (!this.held.size) return
    if (!on) for (const [request, card] of this.held) if (!this.ended.has(request)) this.cards.set(request, card)
    this.held.clear()
    this.changed()
  }

  /** After a read with a failed part: read again `plusReadRetryMs` later, at most `plusReadTries` times in a row. */
  private retryLater(helper: EngineHelper, failed: boolean): void {
    if (!failed) {
      this.failedReads = 0
      return
    }
    const { plusReadTries, plusReadRetryMs } = engineLimits()
    if (++this.failedReads >= plusReadTries) return
    clearTimeout(this.retryTimer)
    this.retryTimer = setTimeout(() => {
      if (this.helper === helper) void this.reread()
    }, plusReadRetryMs)
    this.retryTimer.unref?.()
  }

  private apply(state: string, clients: Array<{ id: string; platform: string; blocked?: true }>): void {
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
      const level = levelOfRole(this.roles.get(client.id))
      const waiting = this.waiting.find((item) => item.identity === client.id)?.request
      return {
        id: client.id,
        name: accountPhoneName(client.platform),
        platform: client.platform,
        ...(joinedAt !== undefined ? { joinedAt } : {}),
        ...(level && !waiting ? { level } : {}),
        ...(waiting ? { waiting } : {}),
        ...(client.blocked ? { blocked: true as const } : {})
      }
    })
    for (const phone of joined) this.joined(phone)
    this.changed()
  }

  /** Applies what `newAccountPhoneAction` decided for a phone that joined. */
  private joined(phone: NetEngineAccountPhone): void {
    const action = newAccountPhoneAction(phone, this.autoAllow)
    switch (action.kind) {
      case 'ask':
        // The helper raises its card (`approval`, kind `account`); the window's notice says it waits for Allow.
        return
      case 'notify':
        this.notify(phone)
        return
    }
  }
}

/** A helper failure on an account answer or setting, in plain words; its code stays in `details.reason`. */
function accountError(error: unknown, overrides: Record<string, string> = {}): NetError {
  const code = helperCode(error)
  const words = code ? (overrides[code] ?? ANSWER_TEXT[code]) : undefined
  if (!words) return error instanceof NetError ? error : new NetError('internal', "That didn't go through.")
  return new NetError(code === 'store_failed' ? 'internal' : 'bad_request', words, { details: { reason: code } })
}

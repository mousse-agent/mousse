import { NetError } from '../../shared/net'
import { accessPreset, type AccessPresetFields } from '../../shared/net/accessPresets'
import type {
  EngineFeature,
  NetEngineAccount,
  NetEngineAccountApproval,
  NetEngineAccountComputer,
  NetEngineAccountNotice,
  NetEngineAccountPhone
} from '../../shared/netEngine/local'
import { helperCode } from './helper/appChannel'
import type { EngineHelper } from './helper/connections'
import { engineLimits } from './limits'
import { shortDeviceId } from './pairing'

type Json = Record<string, unknown>

/** The helper feature that says it has account access (its hello's `features`). */
export const ACCOUNT_FEATURE: EngineFeature = 'account-access'

/**
 * The helper feature for one Allow for chosen computers (account trust §16): "Also allow on" on a phone's card, the
 * other computers' names, this computer's own (`account.label`) and "Accept phone approvals from your other computers".
 */
export const SHARED_ALLOW_FEATURE: EngineFeature = 'account-shared-allow'

/** How many notices about phones wait for a window at most (the oldest go first). */
const NOTICES_KEPT = 20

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
  /** This computer's name, as the account's other computers and phones show it (`account.label`). */
  label?(): string
}

/**
 * This computer's name as `account.label` takes it: no control characters, trimmed, at most 64 bytes of UTF-8 (cut
 * between characters). Empty when nothing is left.
 */
export function accountLabel(name: string): string {
  let label = ''
  for (const char of name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim()) {
    if (Buffer.byteLength(label + char, 'utf8') > 64) break
    label += char
  }
  return label.trim()
}

/** A computer's name from its platform, as the phone app names it: `Mac`, `Windows PC`, `Linux computer`. */
export function accountComputerName(platform: string): string {
  const p = platform.trim().toLowerCase()
  if (p.startsWith('mac') || p.startsWith('darwin')) return 'Mac'
  if (p.startsWith('win')) return 'Windows PC'
  if (p.startsWith('linux')) return 'Linux computer'
  return 'Computer'
}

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

/** An account computer as the last `account.devices` read named it. */
interface AccountComputer {
  endpoint: string
  identity: string
  platform: string
  /** The name it gave itself, when it set one. */
  label?: string
}

/** The other computers in an `account.devices` reply (kind `computer`, with their `label` from a §16 helper). */
function computersOf(reply: Json): AccountComputer[] {
  const members = Array.isArray(reply.members) ? reply.members : []
  return members.flatMap((m) => {
    const member = m && typeof m === 'object' ? (m as Json) : undefined
    if (!member || member.kind !== 'computer' || typeof member.endpoint !== 'string' || !member.endpoint) return []
    const label = typeof member.label === 'string' ? member.label.trim() : ''
    return [
      {
        endpoint: member.endpoint,
        identity: text(member.identity),
        platform: text(member.platform),
        ...(label ? { label } : {})
      }
    ]
  })
}

/** The phone's identity in an account request id (`account-<identity>-<endpoint>`), or empty. */
function identityOfRequest(request: string): string {
  const rest = request.slice(ACCOUNT_REQUEST_PREFIX.length)
  const cut = rest.lastIndexOf('-')
  return request.startsWith(ACCOUNT_REQUEST_PREFIX) && cut > 0 ? rest.slice(0, cut) : ''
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
  /** Reads of `account.pending` or `grants.list` that failed in a row (their cached answer stands meanwhile). */
  private failedReads = 0
  private retryTimer?: ReturnType<typeof setTimeout>
  private port?: AccountPort
  /** The account's other computers, as the last read named them. */
  private computers: AccountComputer[] = []
  /** `account.status`'s `acceptShared`, when it says. */
  private acceptShared?: boolean
  /** Notices about phones waiting for a window to show them (one window each). */
  private notices: NetEngineAccountNotice[] = []
  /** Allows here that named other computers, until the helper says the approval reached Plus: request → phone. */
  private sharing = new Map<string, string>()
  /** The label the helper took (`account.label`), and the one last tried. */
  private labelled?: string
  private labelTried?: string
  /** A label refused for good by this helper (`unknown_op`, `unsupported`, `bad_request`): not sent again. */
  private labelRefused?: string
  private labelling = false
  /**
   * Plus cannot take approvals: this helper refused an Allow that named computers (`unsupported`), or
   * `account.status.sharedAllow` says so. "Also allow on" is not offered meanwhile; a refusal lasts until the helper
   * restarts or `sharedAllow` says `supported`.
   */
  private sharedRefused = false
  /** `account.status`'s `sharedAllow` (`supported`, `unsupported`, `unknown`), when it says. */
  private sharedAllow?: string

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
    this.computers = []
    this.acceptShared = undefined
    this.labelled = undefined
    this.labelTried = undefined
    this.labelRefused = undefined
    this.sharedRefused = false
    this.sharedAllow = undefined
    this.ended = new Set()
    this.restoreOwed = true
    this.failedReads = 0
    clearTimeout(this.retryTimer)
    void this.readAtHello(helper)
  }

  /** What `netEngine.status` carries. */
  view(): { account?: NetEngineAccount } {
    if (this.state === undefined) return {}
    const supported = this.helper?.features?.().includes(ACCOUNT_FEATURE) === true
    if (!supported && this.state === 'off') return {}
    const computers = this.shares() ? this.computers.map(computerView) : []
    return {
      account: {
        state: this.state,
        phones: this.phones,
        ...(this.autoAllow !== undefined ? { autoAllow: this.autoAllow } : {}),
        ...(computers.length ? { computers } : {}),
        ...(this.acceptShared !== undefined ? { acceptShared: this.acceptShared } : {}),
        ...(this.notices.length ? { notices: this.notices } : {})
      }
    }
  }

  /**
   * Whether this helper takes one Allow for chosen computers (account trust §16): it lists the feature, and neither
   * its Plus refused an approval in this helper's run nor `account.status` says Plus cannot take them. Its hello is
   * read before the helper learns what Plus can do, so the feature alone is not enough.
   */
  private shares(): boolean {
    if (this.sharedRefused || this.sharedAllow === 'unsupported') return false
    return this.helper?.features?.().includes(SHARED_ALLOW_FEATURE) === true
  }

  /** The account phones' cards showing, for `netEngine.status`'s `approvals`. */
  approvals(): NetEngineAccountApproval[] {
    return [...this.cards.values()]
  }

  /**
   * The owner's answer on a phone's card: `allow` lets it in at `access` (Work on threads when none is given),
   * saving the level first under the id its row will take, as an invitation's Allow does; `not_now` leaves it
   * waiting (it is listed in Phones on your account, with Allow… to open the card again); `block` blocks it here.
   * `computers`, with `allow`: the other computers ticked under "Also allow on" (memberships), which let the phone in
   * at the same level once the helper's approval reaches them (account trust §16); sent only to a helper that takes it.
   */
  async answer(
    request: string,
    choice: 'allow' | 'not_now' | 'block',
    access?: AccessPresetFields,
    computers?: string[]
  ): Promise<void> {
    const helper = this.require()
    const card = this.cards.get(request) ?? this.waiting.find((item) => item.request === request)
    if (!card) throw new NetError('bad_request', ANSWER_TEXT.no_request!, { details: { reason: 'no_request' } })
    if (this.answering.has(request))
      throw new NetError('bad_request', 'Answered already.', { details: { reason: 'answered' } })
    this.answering.add(request)
    try {
      let fields: Json
      const shared = choice === 'allow' && !!computers?.length && this.shares()
      if (choice === 'allow') {
        const role = this.port?.role(access) ?? 'work'
        if (access) this.port?.saveLevel(card.identity, access)
        fields = { request, yes: true, role, ...(shared ? { computers } : {}) }
      } else fields = choice === 'block' ? { request, yes: false, deny: true } : { request, yes: false }
      let sharedSent = shared
      try {
        try {
          await helper.request('approval.answer', fields)
        } catch (error) {
          if (!shared || helperCode(error) !== 'unsupported') throw error
          // Plus cannot take approvals, and nothing was allowed: Allow here alone, stop offering the other computers
          // for this helper's run, and say calmly that they still ask.
          this.sharedRefused = true
          sharedSent = false
          const { computers: _computers, ...alone } = fields
          await helper.request('approval.answer', alone)
          this.addNotice({
            id: `shared-${request}`,
            kind: 'shared_failed',
            name: this.phoneName(card.identity, card.platform),
            at: Date.now()
          })
        }
      } catch (error) {
        const code = helperCode(error)
        // Gone for good: its card goes. Done but not saved: it goes too, and the owner is told.
        if (code === 'stale' || code === 'no_request' || code === 'store_failed') this.cards.delete(request)
        this.changed()
        void this.reread()
        throw accountError(error)
      }
      this.cards.delete(request)
      if (sharedSent) this.sharing.set(request, this.phoneName(card.identity, card.platform))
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

  /**
   * "Accept phone approvals from your other computers" (account trust §16, on by default): off, an Allow on another
   * computer of the account no longer lets a phone in here, and this computer keeps asking.
   */
  async setAcceptShared(on: boolean): Promise<void> {
    const helper = this.require()
    try {
      const reply = await helper.request('account.accept_shared', { on })
      this.acceptShared = typeof reply.acceptShared === 'boolean' ? reply.acceptShared : on
    } catch (error) {
      this.changed()
      throw accountError(error, AUTO_ALLOW_TEXT)
    }
    this.changed()
    void this.reread()
  }

  /**
   * Tells the helper this computer's name (`account.label`) when it differs from the one it took: at the first read
   * that finds account access on, and when the name changes. `again` (an account read) tries a name that failed before;
   * otherwise (a status read) a name is tried once. A helper without §16 is never asked.
   */
  async tellLabel(again = false): Promise<void> {
    const helper = this.helper
    const label = accountLabel(this.port?.label?.() ?? '')
    if (!helper || !label || this.labelling || !this.shares()) return
    if (this.state === undefined || this.state === 'off') return
    if (label === this.labelled || label === this.labelRefused || (!again && label === this.labelTried)) return
    this.labelling = true
    this.labelTried = label
    try {
      await helper.request('account.label', { label })
      if (this.helper === helper) this.labelled = label
    } catch (error) {
      const code = helperCode(error)
      // Refused for good by this helper; anything else (account off for now, a busy helper) is tried at the next read.
      if (this.helper === helper && (code === 'unknown_op' || code === 'unsupported' || code === 'bad_request'))
        this.labelRefused = label
    } finally {
      this.labelling = false
    }
  }

  /** The name a phone's row and notices use: its row's, else its platform's. */
  private phoneName(identity: string, platform = ''): string {
    return this.phones.find((phone) => phone.id === identity)?.name ?? accountPhoneName(platform)
  }

  /** Keeps a notice for a window to show (`claimNotice`), the newest `NOTICES_KEPT` at most. */
  private addNotice(notice: NetEngineAccountNotice): void {
    this.notices = [...this.notices.filter((item) => item.id !== notice.id), notice].slice(-NOTICES_KEPT)
  }

  /**
   * Another computer of the account allowed a waiting phone here (`approval.ended`, reason `allowed`, with `by`): the
   * level its role gives is saved as a local Allow's is, its row is written, and a window says which computer it was.
   */
  private allowedBy(event: Json, card: NetEngineAccountApproval | undefined): void {
    const request = event.request as string
    const identity = card?.identity || identityOfRequest(request)
    if (!identity) return
    if (typeof event.role === 'string') this.port?.saveLevel(identity, { ...accessPreset(presetOfRole(event.role)).fields })
    this.port?.allowed()
    const by = this.computers.find((computer) => computer.endpoint === event.by)?.label
    this.addNotice({
      id: `allowed-${request}`,
      kind: 'allowed_by',
      name: this.phoneName(identity, card?.platform),
      ...(by ? { by } : {}),
      at: Date.now()
    })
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
    const notice = this.notices.find((item) => item.id === id)
    if (notice) {
      this.notices = this.notices.filter((item) => item !== notice)
      this.changed()
      return { show: true }
    }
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
    // An Allow here that named other computers: `failed` means its approval never reached Plus, so they still ask.
    if (event.ev === 'account.shared' && typeof event.request === 'string') {
      const name = this.sharing.get(event.request)
      if (event.state === 'sent' || event.state === 'failed') this.sharing.delete(event.request)
      if (event.state === 'failed') {
        this.addNotice({
          id: `shared-${event.request}`,
          kind: 'shared_failed',
          name: name ?? this.phoneName(identityOfRequest(event.request)),
          at: Date.now()
        })
        this.changed()
      }
      return
    }
    if (event.kind !== 'account') return
    if (event.ev === 'approval') {
      const card = cardOf(event)
      if (!card) return
      this.ended.delete(card.request)
      this.cards.set(card.request, card)
      this.changed()
      void this.reread()
    } else if (event.ev === 'approval.ended' && typeof event.request === 'string') {
      // allowed, denied, not_now or left: the card goes; a phone still waiting shows on its row.
      const card = this.cards.get(event.request) ?? this.waiting.find((item) => item.request === event.request)
      if (event.reason === 'allowed' && typeof event.by === 'string' && event.by) this.allowedBy(event, card)
      this.cards.delete(event.request)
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
    this.acceptShared = typeof status.acceptShared === 'boolean' ? status.acceptShared : undefined
    this.sharedAllow = typeof status.sharedAllow === 'string' ? status.sharedAllow : undefined
    // The helper says now that Plus takes approvals (a newer Plus since an Allow was refused): offer them again.
    if (this.sharedAllow === 'supported') this.sharedRefused = false
    this.computers = computersOf(devices)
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
    void this.tellLabel(true)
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

/** What a card shows of another account computer: its name (or its platform's) and short device id. */
function computerView(computer: AccountComputer): NetEngineAccountComputer {
  return {
    endpoint: computer.endpoint,
    name: computer.label ?? accountComputerName(computer.platform),
    device: computer.identity ? shortDeviceId(computer.identity) : ''
  }
}

/** A helper failure on an account answer or setting, in plain words; its code stays in `details.reason`. */
function accountError(error: unknown, overrides: Record<string, string> = {}): NetError {
  const code = helperCode(error)
  const words = code ? (overrides[code] ?? ANSWER_TEXT[code]) : undefined
  if (!words) return error instanceof NetError ? error : new NetError('internal', "That didn't go through.")
  return new NetError(code === 'store_failed' ? 'internal' : 'bad_request', words, { details: { reason: code } })
}

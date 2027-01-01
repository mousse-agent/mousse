import { NetError } from '../../shared/net'
import {
  plusLinked,
  type NetEngineAccount,
  type NetEnginePlus,
  type NetEnginePlusPicture,
  type NetEnginePlusProfile,
  type NetEnginePlusUsernameCheck,
  type NetEngineRelayClass,
  type NetEngineRemoval,
  type NetEngineRemovalAsk,
  type NetEngineRemovalHost,
  type PlusState
} from '../../shared/netEngine/local'
import { helperCode } from './helper/appChannel'
import type { EngineHelper } from './helper/connections'
import { EngineAccount } from './account'
import { engineLimits } from './limits'
import { DEFAULT_PLUS_URL, DEFAULT_PLUS_WEB_ORIGIN } from './plusAddress'
import { PLUS_CODE_REJECTED } from '../../shared/netEngine/plusLink'
import {
  PICTURE_NOT_OFFERED,
  PLUS_PHOTO_MAX_TEXT,
  PLUS_USERNAME,
  PLUS_USERNAME_INVALID,
  PLUS_USERNAME_RESERVED,
  PLUS_USERNAME_TAKEN
} from '../../shared/netEngine/local'

type Json = Record<string, unknown>

export { PICTURE_NOT_OFFERED, PLUS_CODE_REJECTED }

/** What the helper's Plus failures read as (design A.2). A code with none here reads as `PLUS_FAILED`. */
const PLUS_TEXT: Record<string, string> = {
  plus_off: "This build isn't set up for Mousse ID.",
  not_linked: 'Sign in to Mousse ID first.',
  unreachable: "Mousse ID can't be reached. Try again later.",
  not_plus: 'No active Plus plan.',
  unauthorized: 'Mousse ID could not verify this computer. Try signing in again.',
  unlinked: 'Mousse ID removed this computer. Sign in to link it again.',
  rate_limited: 'Too many tries. Wait a moment.',
  // `plus.link.code` (sign-in through the browser, design A.3 "Return links").
  bad_code: "That isn't a sign-in code. Copy it from the Mousse ID page and try again.",
  no_link: 'No sign-in is waiting for a code. Sign in again.',
  code_rejected: PLUS_CODE_REJECTED
}

/** What the picker reads as when Plus offers no picture this computer may load. */
export const NO_PICTURES = "Mousse ID didn't offer any pictures. Try again later."

/**
 * What a refused picture change (`plus.profile.set`) reads as, beside `PLUS_TEXT`: Plus's own refusals of a default
 * picture (docs in mousse-plus `profile-api.md`). The helper does not pass Plus's wait on, so a busy Plus reads as
 * a few seconds.
 */
const PICTURE_TEXT: Record<string, string> = {
  ...PLUS_TEXT,
  unavailable: 'Mousse ID is busy. Try again in a few seconds.',
  forbidden: "This Mousse ID is closing, so its picture can't change.",
  invalid: PICTURE_NOT_OFFERED
}

/** What a refused photo (`plus.profile.avatar`) reads as. */
const PHOTO_TEXT: Record<string, string> = {
  ...PICTURE_TEXT,
  rate_limited: 'Too many new pictures. Try again in an hour.',
  invalid: "That file isn't a picture Mousse ID can use. Pick a PNG, JPEG or WebP.",
  too_large: 'That picture is too large.'
}

/** What a refused username (`plus.profile.check`, `plus.profile.set`) reads as. */
const USERNAME_TEXT: Record<string, string> = {
  ...PICTURE_TEXT,
  rate_limited: "The username can't change again so soon. Try later.",
  forbidden: "This Mousse ID is closing, so its username can't change.",
  invalid: PLUS_USERNAME_INVALID,
  reserved: PLUS_USERNAME_RESERVED,
  taken: PLUS_USERNAME_TAKEN
}

/** How much base64 goes to the helper in one line (its line limit is 64 KiB); a whole number of base64 groups. */
const PHOTO_PART = 60_000

/** What a helper failure on this computer (`error: "local"`) reads as, by its `local` reason code. */
const PLUS_LOCAL_TEXT: Record<string, string> = {
  plus_key_create: "Couldn't save the Mousse ID key in the system keyring. Try again.",
  plus_key_load: "Couldn't read the Mousse ID key from the system keyring. Try again.",
  username_invalid: PLUS_USERNAME_INVALID,
  avatar_too_large: 'That picture is too large.',
  avatar_type: "That file isn't a picture Mousse ID can use. Pick a PNG, JPEG or WebP."
}

/** What a Plus failure with no words here reads as: the helper's own reason never shows. */
export const PLUS_FAILED = "The Mousse ID request didn't go through."

/** What a sign-in reads as when Plus names a page that is neither on the Plus address nor a listed website. */
export const PLUS_WRONG_PAGE = "Mousse ID named a sign-in page that isn't on its address."

/**
 * The setting naming the Plus website's origins when they differ from the Plus address: `https://host[:port]`
 * entries separated by commas. Unset (the default) means the Plus address and the default Plus website
 * (`https://dash.mousse.work`); an entry that is not a bare `https` origin is ignored. The dashboard links open the
 * first entry (`plusDashboardOrigin`).
 */
export const PLUS_WEB_ORIGINS_VARIABLE = 'MOUSSE_NET_ENGINE_PLUS_WEB_ORIGINS'

/**
 * The switch for Mousse Plus over the networking engine (Phase 4). On by default, now that the Plus server serves
 * the engine. `0` turns it off: the engine then sends the helper no Plus request, ignores its Plus events and shows
 * no Plus state.
 */
export const ENGINE_PLUS_VARIABLE = 'MOUSSE_NET_ENGINE_PLUS'

/** Whether Mousse Plus goes through the networking engine (`ENGINE_PLUS_VARIABLE`). */
export const enginePlusOn = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env[ENGINE_PLUS_VARIABLE]?.trim() !== '0'

/** The listed Plus website origins (`PLUS_WEB_ORIGINS_VARIABLE`), https only. */
export function plusWebOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const listed = env[PLUS_WEB_ORIGINS_VARIABLE]
  if (listed === undefined) return new Set([DEFAULT_PLUS_WEB_ORIGIN])
  const origins = new Set<string>()
  for (const entry of listed.split(',')) {
    const text = entry.trim().replace(/\/$/, '')
    if (!text) continue
    try {
      const url = new URL(text)
      if (url.protocol === 'https:' && url.origin === text) origins.add(url.origin)
    } catch {
      // Not an origin: ignored.
    }
  }
  return origins
}

/**
 * The Plus website the dashboard links open: the first listed Plus website (`PLUS_WEB_ORIGINS_VARIABLE`), the same
 * list sign-in takes its page from; the default Plus website when none is listed.
 */
export function plusDashboardOrigin(env: NodeJS.ProcessEnv = process.env): string {
  return plusWebOrigins(env).values().next().value ?? DEFAULT_PLUS_WEB_ORIGIN
}

/** The origin of an `http(s)` URL with no user name or password in it, or undefined. */
function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    const parsed = new URL(url)
    if (parsed.username || parsed.password) return undefined
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : undefined
  } catch {
    return undefined
  }
}

const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

/**
 * The picture's address when it is a well-formed `https:` one, or `http:` on loopback (a local Plus stand-in, as for
 * `openPlusPage`), on one of `origins`, the Plus this computer is signed in to (`EnginePlus.pictureOrigins`); anything
 * else is not shown. So a loopback picture passes only when the Plus address itself is loopback.
 */
export function safeAvatarUrl(value: unknown, origins: ReadonlySet<string>): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined
  try {
    const url = new URL(value)
    const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    const shape = (url.protocol === 'https:' || loopback) && !url.username && !url.password
    return shape && origins.has(url.origin) ? url.href : undefined
  } catch {
    return undefined
  }
}

/** A default picture's id as Plus names them (`lilac`, `sorbet`, ...): what the window may send back. */
export function isPlusPictureId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(value)
}

/** A photo as the window sends it: whole base64 text, of a size the helper's parts can carry. */
export function isPlusPhoto(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= PLUS_PHOTO_MAX_TEXT &&
    value.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value)
  )
}

/**
 * The default pictures from `plus.profile.defaults` `defaults`, in Plus's order: each with an id the window may send
 * back and an address it may load (`safeAvatarUrl`); anything else, and a repeated id, is left out.
 */
export function picturesOf(value: unknown, origins: ReadonlySet<string>): NetEnginePlusPicture[] {
  const pictures: NetEnginePlusPicture[] = []
  for (const entry of Array.isArray(value) ? value.slice(0, 64) : []) {
    const raw = entry && typeof entry === 'object' ? (entry as Json) : {}
    const url = safeAvatarUrl(raw.url, origins)
    if (isPlusPictureId(raw.id) && url && !pictures.some((p) => p.id === raw.id)) pictures.push({ id: raw.id, url })
  }
  return pictures
}

/** `{username, avatarUrl, revision}` from `plus.status` `profile` or a `plus.profile` event; undefined when unusable. */
export function profileOf(value: unknown, origins: ReadonlySet<string>): NetEnginePlusProfile | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Json
  const username = str(raw.username)?.trim()
  const avatarUrl = safeAvatarUrl(raw.avatarUrl, origins)
  const revision = typeof raw.revision === 'number' && Number.isFinite(raw.revision) ? raw.revision : 0
  if (!username && !avatarUrl) return undefined
  return { ...(username ? { username: username.slice(0, 64) } : {}), ...(avatarUrl ? { avatarUrl } : {}), revision }
}

const obj = (value: unknown): Json | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined

function pool(value: unknown): NetEnginePlus['bulk'] {
  const p = obj(value)
  if (!p) return undefined
  return {
    ...(num(p.allowance) !== undefined ? { allowance: num(p.allowance) } : {}),
    ...(num(p.used) !== undefined ? { used: num(p.used) } : {}),
    ...(num(p.available) !== undefined ? { available: num(p.available) } : {}),
    ...(num(p.debt) ? { debt: num(p.debt) } : {})
  }
}

/**
 * Plus's state from `plus.status` or a `plus.state` event (§7). A word it does not know reads as `unlinked`, never as
 * connected; `offline` with no time reads as offline from now.
 */
export function readPlusState(value: Json): PlusState {
  switch (value.state) {
    case 'linking':
    case 'connected':
    case 'degraded':
      return { state: value.state }
    case 'offline':
      return { state: 'offline', since: num(value.since) ?? Math.floor(Date.now() / 1000) }
    default:
      return { state: 'unlinked' }
  }
}

function relayClass(value: unknown): NetEngineRelayClass | undefined {
  const c = obj(value)
  const state = str(c?.state)
  if (!c || (state !== 'funded' && state !== 'paused' && state !== 'unfunded')) return undefined
  const error = str(c.refill_error)
  const refillError = error === 'unauthorized' ? 'forbidden' : error === 'unlinked' ? 'revoked' : error
  return {
    state,
    bytesLeft: num(c.bytes_left) ?? 0,
    ...(num(c.lasts_secs) !== undefined ? { lastsSecs: num(c.lasts_secs) } : {}),
    ...(refillError ? { refillError } : {})
  }
}

function removal(value: unknown): NetEngineRemoval | undefined {
  const r = obj(value)
  if (!r || !str(r.id) || !str(r.host) || !str(r.removed) || !str(r.state)) return undefined
  return {
    id: str(r.id)!,
    host: str(r.host)!,
    removed: str(r.removed)!,
    name: str(r.name) ?? '',
    grant: num(r.grant) ?? 0,
    state: str(r.state)!,
    ...(str(r.result) ? { result: str(r.result) } : {})
  }
}

function ask(value: unknown): NetEngineRemovalAsk | undefined {
  const a = obj(value)
  if (!a || !str(a.identity) || !str(a.host) || num(a.grant) === undefined) return undefined
  return {
    identity: str(a.identity)!,
    name: str(a.name) ?? '',
    host: str(a.host)!,
    grant: num(a.grant)!
  }
}

/** The `local` reason code a helper failure on this computer carries (`plus_key_create`, ...), if any. */
function localCode(error: unknown): string | undefined {
  const local = (error as { details?: { local?: unknown } } | undefined)?.details?.local
  return typeof local === 'string' ? local : undefined
}

/**
 * A helper failure as the window shows it; its code stays in `details.reason`, and a failure on this computer
 * keeps what failed in `details.local`.
 */
function plusError(error: unknown, texts: Record<string, string> = PLUS_TEXT): NetError {
  const code = helperCode(error)
  if (!code) return error instanceof NetError ? error : new NetError('internal', PLUS_FAILED)
  const local = localCode(error)
  const text = (local && PLUS_LOCAL_TEXT[local]) || texts[code]
  const kind = code === 'unreachable' ? 'route_unreachable' : code === 'unlinked' ? 'revoked' : text && !local ? 'forbidden' : 'internal'
  return new NetError(kind, text ?? PLUS_FAILED, { details: { reason: code, ...(local ? { local } : {}) } })
}

/** `live`: Plus tells every change from now on. `seq` moved: the account's Groups are not what was last listed. */
export type GroupsHeard = { live: boolean; seq?: number }

/**
 * Mousse Plus and "Remove on all my hosts" for one profile (Phase 4, M16 and M17): what the helper says on
 * `plus.*` and `removal.*`, kept so `netEngine.status` answers at once, and the calls the window makes. The
 * helper is Plus's only client; the window opens the Plus website itself and the user types the code there.
 */
export class EnginePlus {
  private plus?: NetEnginePlus
  /** Plus had removed this computer when it last signed out (`plus.link` `already_unlinked`): said until a sign-in. */
  private revoked = false
  private statusRevision = 0
  private linkGeneration = 0
  private linkIdentity?: string
  private readonly linkListeners = new Set<(gen: number, linked: boolean, account?: string) => void>()
  private readonly groupsListeners = new Set<(heard: GroupsHeard) => void>()
  private readonly pictureListeners = new Set<() => void>()
  /** The address of the profile's picture when `pictureListeners` were last told. */
  private pictureTold?: string
  /** The last word of the stream. It can come before the read that says who is signed in. */
  private groupsHeard?: GroupsHeard
  private signingOut = false
  /** The Plus relay as the helper last said; shown once `plus.status` has said whether this computer is signed in. */
  private relay?: NetEnginePlus['relay']
  /** The Plus address the helper uses (`plus.status`'s `url`): a sign-in page must be on it. */
  private origin?: string
  /** Plus refused the last code handed back for the sign-in under way; cleared by a new start or code. */
  private codeRejected = false
  /** The default pictures' ids the last `pictures()` read offered: the only ones `setPicture` sends. */
  private offered = new Set<string>()
  private removals = new Map<string, NetEngineRemoval>()
  private asks: NetEngineRemovalAsk[] = []
  private helper?: EngineHelper
  private off?: () => void
  /** Phones on the Plus account (account trust); read again when Plus links or unlinks. */
  readonly account: EngineAccount

  constructor(private readonly changed: () => void) {
    this.account = new EngineAccount(changed)
  }

  /** Whether this computer is signed in to Mousse ID, as the helper last said. */
  linked(): boolean {
    return plusLinked(this.plus)
  }

  /** Monotonic counter bumped whenever the helper restarts, unlinks, or changes linked account. */
  generation(): number {
    return this.linkGeneration
  }

  /** Subscribes to link generation changes (attach, unlink, link/account change). */
  onLinkChange(listener: (gen: number, linked: boolean, account?: string) => void): () => void {
    this.linkListeners.add(listener)
    return () => {
      this.linkListeners.delete(listener)
    }
  }

  /**
   * What the helper's stream from Plus says of this account's Groups: whether it is live, and a number that changes
   * with them. A helper from before the stream says nothing.
   */
  onGroups(listener: (heard: GroupsHeard) => void): () => void {
    this.groupsListeners.add(listener)
    return () => {
      this.groupsListeners.delete(listener)
    }
  }

  /** The Mousse ID has another picture than before, also when its first one is heard after a start. */
  onPicture(listener: () => void): () => void {
    this.pictureListeners.add(listener)
    return () => {
      this.pictureListeners.delete(listener)
    }
  }

  private tellPicture(): void {
    const url = this.plus?.profile?.avatarUrl
    if (url === this.pictureTold) return
    this.pictureTold = url
    for (const listener of [...this.pictureListeners]) listener()
  }

  private bumpLink(linked: boolean, account?: string): void {
    this.linkGeneration++
    this.linkIdentity = linked ? (account ?? 'linked') : 'unlinked'
    for (const listener of [...this.linkListeners]) {
      try {
        listener(this.linkGeneration, linked, account)
      } catch {
        // One listener cannot block other link observers.
      }
    }
    if (linked && this.groupsHeard) this.tellGroups(this.groupsHeard)
  }

  private tellGroups(heard: GroupsHeard): void {
    this.groupsHeard = heard
    for (const listener of [...this.groupsListeners]) {
      try {
        listener(heard)
      } catch {
        // One listener's failure never keeps the others from hearing.
      }
    }
  }

  /** A helper said hello: nothing the last one said stands; read its state, and follow its events. */
  attach(helper: EngineHelper): void {
    this.off?.()
    this.helper = helper
    this.plus = undefined
    this.revoked = false
    this.statusRevision++
    this.linkGeneration++
    this.linkIdentity = undefined
    this.groupsHeard = undefined
    this.pictureTold = undefined
    this.relay = undefined
    this.origin = undefined
    this.codeRejected = false
    this.offered = new Set()
    this.removals = new Map()
    this.asks = []
    this.account.attach(helper)
    this.off = helper.onEvent((event) => this.event(event))
    const revision = this.statusRevision
    if (enginePlusOn()) void this.read(helper, 'plus.status', (reply) => {
      if (this.statusRevision === revision) this.status(reply)
    })
    void this.read(helper, 'removal.list', (reply) => this.list(reply))
  }

  /**
   * One read at hello. A helper that just started (or is busy) is asked again `plusReadRetryMs` later, at most
   * `plusReadTries` times; one without Plus (`unknown_op`) is not.
   */
  private async read(helper: EngineHelper, op: string, apply: (reply: Json) => void): Promise<void> {
    const { plusReadTries, plusReadRetryMs } = engineLimits()
    for (let attempt = 1; ; attempt++) {
      try {
        const reply = await helper.request(op)
        if (this.helper === helper) apply(reply)
        return
      } catch (error) {
        if (this.helper !== helper || helperCode(error) === 'unknown_op' || attempt >= plusReadTries) return
        await new Promise((resolve) => setTimeout(resolve, plusReadRetryMs))
        if (this.helper !== helper) return
      }
    }
  }

  /**
   * What `netEngine.status` carries; `nameOf` names a host this computer is paired with, and `relayInUse` says a
   * connection runs through a Mousse relay now.
   */
  view(nameOf: (identity: string) => string | undefined = () => undefined, relayInUse = false): {
    plus?: NetEnginePlus
    removals?: NetEngineRemoval[]
    removalAsks?: NetEngineRemovalAsk[]
    account?: NetEngineAccount
  } {
    const named = <T extends { host: string }>(item: T): T => {
      const hostName = nameOf(item.host)
      return hostName ? { ...item, hostName } : item
    }
    return {
      ...(this.plus && enginePlusOn()
        ? { plus: { ...this.plus, dashboard: plusDashboardOrigin(), ...(relayInUse ? { relayInUse: true } : {}) } }
        : {}),
      ...(this.removals.size ? { removals: [...this.removals.values()].map(named) } : {}),
      ...(this.asks.length ? { removalAsks: this.asks.map(named) } : {}),
      ...this.account.view()
    }
  }

  private status(reply: Json): void {
    ++this.statusRevision
    const link = obj(reply.link)
    const state = readPlusState(reply)
    if (state.state !== 'unlinked') this.revoked = false
    const linked = plusLinked(state)
    const account = linked ? obj(reply.account) : undefined
    const usage = linked ? obj(reply.usage) : undefined
    const relay = this.relay
    const wasLinked = this.plus && plusLinked(this.plus)
    this.origin = originOf(str(reply.url)) ?? this.origin
    const linkResult = this.revoked ? 'revoked' : str(reply.link_result)
    const linkedAccount = linked ? str(reply.linked_account) : undefined
    // A Plus or helper without profiles sends none: the window shows the default picture. A status read before a newer
    // profile arrived (a picture just chosen, a `plus.profile` event) does not take it back while the account is the
    // same one.
    const read = linked ? profileOf(reply.profile, this.pictureOrigins()) : undefined
    const held = linked && this.plus && plusLinked(this.plus) && this.plus.linkedAccount === linkedAccount ? this.plus.profile : undefined
    const profile = held && (!read || read.revision < held.revision) ? held : read
    this.plus = {
      ...state,
      configured: reply.configured !== false,
      // A sign-in page off the Plus address is not shown.
      ...(state.state === 'linking' && link && this.shownLink(link) ? { link: this.shownLink(link) } : {}),
      ...(linkResult ? { linkResult } : {}),
      ...(linkedAccount ? { linkedAccount } : {}),
      ...(profile ? { profile } : {}),
      ...(this.codeRejected && link ? { codeRejected: true } : {}),
      ...(str(account?.plan) ? { plan: str(account?.plan) } : {}),
      ...(str(account?.plan_id) ? { planId: str(account?.plan_id) } : {}),
      ...(num(account?.period_ends_at) ? { periodEndsAt: num(account?.period_ends_at) } : {}),
      ...(pool(usage?.bulk) ? { bulk: pool(usage?.bulk) } : {}),
      ...(pool(usage?.interactive) ? { interactive: pool(usage?.interactive) } : {}),
      ...(num(usage?.period_ends_at) ? { usageResetsAt: num(usage?.period_ends_at) } : {}),
      ...(linked && relay ? { relay } : {})
    }
    if (wasLinked !== undefined && wasLinked !== linked) this.account.plusLinkChanged()
    const nextIdentity = linked ? (linkedAccount ?? 'linked') : 'unlinked'
    if (this.linkIdentity !== nextIdentity) this.bumpLink(linked, linkedAccount)
    this.tellPicture()
    this.changed()
  }

  /**
   * Where a Mousse ID picture may come from: the Plus address the helper uses, and the default Plus address, which
   * Plus builds every picture address from (a helper pointed at another address of the same Plus still gets those).
   */
  private pictureOrigins(): Set<string> {
    const origins = new Set([originOf(DEFAULT_PLUS_URL)!])
    if (this.origin) origins.add(this.origin)
    return origins
  }

  /** A new revision of the Mousse ID profile shows; an older one, or one while signed out, is dropped. */
  private showProfile(value: unknown): void {
    const profile = profileOf(value, this.pictureOrigins())
    if (!this.plus || !plusLinked(this.plus) || !profile || (this.plus.profile && this.plus.profile.revision > profile.revision)) return
    this.plus = { ...this.plus, profile }
    this.tellPicture()
    this.changed()
  }

  private list(reply: Json): void {
    this.removals = new Map()
    for (const r of Array.isArray(reply.removals) ? reply.removals : []) {
      const item = removal(r)
      if (item) this.removals.set(item.id, item)
    }
    this.asks = (Array.isArray(reply.asks) ? reply.asks : []).flatMap((a) => ask(a) ?? [])
    this.changed()
  }

  private event(event: Json): void {
    if (typeof event.ev === 'string' && event.ev.startsWith('plus.') && !enginePlusOn()) return
    switch (event.ev) {
      // `plus.state` carries the whole status, on every change of the state (§7).
      case 'plus.status':
      case 'plus.state':
        return this.status(event)
      case 'plus.link':
        this.statusRevision++
        if (event.state === 'unlinked') {
          this.revoked = !this.signingOut && event.already_unlinked === true
          this.linkIdentity = undefined
          this.groupsHeard = undefined
          this.status({ configured: this.plus?.configured, state: 'unlinked' })
        }
        // Plus refused a code handed back (the sign-in goes on); otherwise the sign-in ended or the computer
        // signed out. Either way, read the whole state again.
        this.codeRejected = event.state === 'code_rejected'
        // `already_unlinked` (mousse-net 85b9e04): Plus had unlinked this computer already (from the website, or the
        // account closed). The helper signed out here all the same and `plus.unlink` succeeded: the state read now
        // is signed out, with nothing to show as an error.
        void this.refreshStatus()
        return
      case 'plus.profile':
        return this.showProfile(event)
      case 'plus.groups':
        return this.tellGroups({ live: event.state === 'connected', seq: num(event.seq) })
      case 'plus.relay': {
        const interactive = relayClass(event.interactive)
        const bulk = relayClass(event.bulk)
        return this.setRelay({ ...(interactive ? { interactive } : {}), ...(bulk ? { bulk } : {}) })
      }
      case 'plus.relay.paused': {
        // Copies over the Plus relay pause and resume on their own; the window shows a line, never a prompt.
        const relay = { ...this.relay }
        const cls =
          event.class === 'bulk'
            ? 'bulk'
            : event.class === 'interactive'
              ? 'interactive'
              : undefined
        if (!cls) return
        const current = relay[cls] ?? { state: 'unfunded' as const, bytesLeft: 0 }
        relay[cls] = {
          ...current,
          state: event.paused === true ? 'paused' : current.bytesLeft > 0 ? 'funded' : 'unfunded'
        }
        return this.setRelay(relay)
      }
      case 'removal.state': {
        const item = removal(event)
        if (item) {
          this.removals.set(item.id, item)
          this.changed()
        }
        return
      }
      case 'removal.ask': {
        const item = ask(event)
        if (item && !this.asks.some((a) => a.host === item.host && a.grant === item.grant)) {
          this.asks = [...this.asks, item]
          this.changed()
        }
        return
      }
    }
  }

  /** The Plus relay's state; it shows with the Plus state, never in place of it (nothing here says signed in). */
  private setRelay(relay: NonNullable<NetEnginePlus['relay']>): void {
    this.relay = relay
    if (plusLinked(this.plus)) this.plus = { ...this.plus!, relay }
    this.changed()
  }

  /**
   * A sign-in as the window shows it: a page off the Plus address is not shown, and with a browser page (a newer
   * Plus) only that page counts, since the typed code does not find such a sign-in.
   */
  private shownLink(link: Json): NonNullable<NetEnginePlus['link']> | undefined {
    const browserUrl = str(link.browser_url)
    if (browserUrl) {
      if (!this.onPlus(browserUrl)) return undefined
    } else if (!str(link.user_code) || !this.onPlus(str(link.verify_url))) return undefined
    return {
      userCode: str(link.user_code) ?? '',
      verifyUrl: str(link.verify_url) ?? '',
      expiresAt: num(link.expires_at) ?? 0,
      ...(browserUrl ? { browserUrl } : {})
    }
  }

  /** Whether `url` is on the Plus address the helper said, or an https page on a listed Plus website. */
  private onPlus(url: string | undefined): boolean {
    const origin = originOf(url)
    if (!origin) return false
    if (this.origin && origin === this.origin) return true
    return url!.startsWith('https:') && plusWebOrigins().has(origin)
  }

  private require(): EngineHelper {
    if (!this.helper) throw new NetError('peer_offline', 'The networking helper is not running.')
    return this.helper
  }

  private async refreshStatus(): Promise<void> {
    if (!enginePlusOn()) return
    try {
      const helper = this.require()
      const revision = this.statusRevision
      const status = await helper.request('plus.status')
      if (this.helper === helper && this.statusRevision === revision) this.status(status)
    } catch {
      // Read again on the next event.
    }
  }

  private async call(op: string, fields: Json = {}, texts?: Record<string, string>): Promise<Json> {
    if (op.startsWith('plus.') && !enginePlusOn()) throw new NetError('forbidden', PLUS_TEXT.plus_off!)
    try {
      return await this.require().request(op, fields)
    } catch (error) {
      throw plusError(error, texts)
    }
  }

  /**
   * Sign in. A newer Plus answers a browser page (`browserUrl`): the window opens it, and the browser hands the
   * code back to the helper (or the user pastes it, `submitCode`). An older one answers only a code, which the
   * user types on the website the window opens.
   */
  async signIn(): Promise<{ userCode: string; verifyUrl: string; expiresAt: number; browserUrl?: string }> {
    this.codeRejected = false
    const reply = await this.call('plus.link.start')
    await this.refreshStatus()
    const browserUrl = str(reply.browser_url)
    if (!this.onPlus(browserUrl ?? str(reply.verify_url))) {
      // The helper would keep polling Plus for a sign-in nobody can finish here.
      await this.require()
        .request('plus.link.cancel')
        .catch(() => undefined)
      await this.refreshStatus()
      throw new NetError('forbidden', PLUS_WRONG_PAGE)
    }
    return {
      userCode: str(reply.user_code) ?? '',
      verifyUrl: str(reply.verify_url) ?? '',
      expiresAt: num(reply.expires_at) ?? 0,
      ...(browserUrl ? { browserUrl } : {})
    }
  }

  /** The code the Plus page showed, pasted when the browser could not hand it back on its own. */
  async submitCode(code: string): Promise<void> {
    this.codeRejected = false
    await this.call('plus.link.code', { code: code.trim() })
    await this.refreshStatus()
  }

  async cancelSignIn(): Promise<void> {
    await this.call('plus.link.cancel')
    await this.refreshStatus()
  }

  async refresh(): Promise<void> {
    const revision = this.statusRevision
    const reply = await this.call('plus.refresh')
    if (this.statusRevision === revision) this.status(reply)
  }

  /**
   * The default pictures Plus offers, for the picker: only those this computer may load, which `setPicture` then
   * takes. None to offer is an error, and so is a list that came from a helper that restarted meanwhile.
   */
  async pictures(): Promise<NetEnginePlusPicture[]> {
    const helper = this.helper
    const pictures = picturesOf((await this.call('plus.profile.defaults')).defaults, this.pictureOrigins())
    // A list read from a helper that has since restarted is not kept, so it is not answered either.
    if (this.helper !== helper) throw new NetError('internal', PLUS_FAILED)
    this.offered = new Set(pictures.map((picture) => picture.id))
    // None at all (Plus sent none, or none it sent may be loaded) reads as one plain line, not an empty grid.
    if (!pictures.length) throw new NetError('internal', NO_PICTURES)
    return pictures
  }

  /**
   * Choose default picture `id`, one the last `pictures()` offered (anything else is refused before Plus is asked).
   * Plus answers the profile as it is now, which shows at once under the same revision rule as the `plus.profile`
   * event the helper also sends, unless this computer signed out or into another account meanwhile.
   */
  async setPicture(id: string): Promise<void> {
    if (!this.offered.has(id)) throw new NetError('bad_request', PICTURE_NOT_OFFERED)
    await this.setProfile({ avatar: id }, PICTURE_TEXT)
  }

  /**
   * Use `data` (base64) as the picture. The helper takes it in parts, and Plus answers with the last one; the new
   * picture then arrives as a `plus.profile` event. A photo never finishes under another account than it began with.
   */
  async setPhoto(data: string): Promise<void> {
    const same = this.sameAccount()
    let upload: string | undefined
    for (let at = 0; at < data.length; at += PHOTO_PART) {
      if (!same()) throw new NetError('internal', PLUS_FAILED)
      const more = at + PHOTO_PART < data.length
      const reply = await this.call(
        'plus.profile.avatar',
        { data: data.slice(at, at + PHOTO_PART), ...(upload ? { upload } : {}), ...(more ? { more } : {}) },
        PHOTO_TEXT
      )
      upload = str(reply.upload) ?? upload
      if (more && !upload) throw new NetError('internal', PLUS_FAILED)
    }
  }

  /** Whether `username` is free on Mousse ID, and when it is not, why and a free one near it. */
  async checkUsername(username: string): Promise<NetEnginePlusUsernameCheck> {
    const reply = await this.call('plus.profile.check', { username }, USERNAME_TEXT)
    const reason = (['invalid', 'reserved', 'taken'] as const).find((word) => word === reply.reason)
    const suggestion = str(reply.suggestion)
    return {
      available: reply.available === true,
      ...(reason ? { reason } : {}),
      ...(suggestion && PLUS_USERNAME.test(suggestion) ? { suggestion } : {})
    }
  }

  async setUsername(username: string): Promise<void> {
    await this.setProfile({ username }, USERNAME_TEXT)
  }

  /** Change the profile. An answer that comes after signing out, or into another account, changes nothing. */
  private async setProfile(fields: Json, texts: Record<string, string>): Promise<void> {
    const same = this.sameAccount()
    const reply = await this.call('plus.profile.set', fields, texts)
    if (same()) this.showProfile(reply.profile)
  }

  /** Answers whether this is still the same helper, signed in to the same account as now. */
  private sameAccount(): () => boolean {
    const helper = this.helper
    const account = this.plus?.linkedAccount
    return () => this.helper === helper && plusLinked(this.plus) && this.plus?.linkedAccount === account
  }

  async signOut(): Promise<void> {
    this.signingOut = true
    try {
      await this.call('plus.unlink')
      this.revoked = false
    } finally {
      this.signingOut = false
      await this.refreshStatus()
    }
  }

  /** For each host where this computer is an owner: the grant its last list named for `identity`. */
  async plan(identity: string): Promise<NetEngineRemovalHost[]> {
    const reply = await this.call('removal.plan', { identity })
    return (Array.isArray(reply.hosts) ? reply.hosts : []).flatMap((h) => {
      const host = obj(h)
      if (!host || !str(host.host)) return []
      return [{ host: str(host.host)!, name: str(host.name) ?? '', grant: num(host.grant) ?? null }]
    })
  }

  /** Remove `identity` on each confirmed host, naming the grant id the user saw there. */
  async removeEverywhere(
    identity: string,
    name: string,
    hosts: Array<{ host: string; grant: number }>
  ): Promise<void> {
    const reply = await this.call('removal.confirm', { identity, name, hosts })
    for (const r of Array.isArray(reply.removals) ? reply.removals : []) {
      const item = removal(r)
      if (item) this.removals.set(item.id, item)
    }
    this.changed()
  }

  /** The answer to "<X> is also on <host>. Remove it there?". */
  async answer(identity: string, host: string, grant: number, yes: boolean): Promise<void> {
    const reply = await this.call('removal.ask.answer', { identity, host, grant, yes })
    this.asks = this.asks.filter((a) => !(a.identity === identity && a.host === host))
    for (const r of Array.isArray(reply.removals) ? reply.removals : []) {
      const item = removal(r)
      if (item) this.removals.set(item.id, item)
    }
    this.changed()
  }
}

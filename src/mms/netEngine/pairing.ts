import { createHash } from 'node:crypto'
import { NetError } from '../../shared/net/errors'
import type { NodeId } from '../../shared/net'
import { accessPreset, type AccessPresetFields } from '../../shared/net/accessPresets'
import {
  directCode,
  isNetEngineWay,
  isSshParked,
  type GrantWay,
  type NetEngineEnded,
  type NetEngineEndedWhy,
  type NetEngineWay,
  type NetEngineInviteApproval,
  type NetEngineDirectInvite,
  type NetEngineDirectJoin,
  type NetEngineDirectStep,
  type NetEngineInvite,
  type NetEngineLinkInvite,
  type NetEngineLinkJoin,
  type NetEngineSshParked,
  type NetEngineUnpairedWhy
} from '../../shared/netEngine/local'
import type { EngineCaller } from '../net/contracts'
import { grantName } from './access'
import { helperAttempts, helperCode, helperWhy } from './helper/appChannel'
import type { EngineHelper } from './helper/connections'
import { engineLimits } from './limits'
import { MANAGED_BY_ACCOUNT_TEXT, accountLeaveError, presetOfRole } from './account'
import { approvedHints, loopbackClass, ownerRoutes, pairbackRoutes, privateRoute, splitPairback } from './routes'
import { allowedWays } from './deviceWays'
import { grantRole } from './roles'
import type { EngineSessions } from './sessions'
import type { EngineConnection } from './session/transport'
import {
  ACCOUNT_PHONE,
  accountReservation,
  computerReservation,
  directionOf,
  isPairedState,
  isServingState,
  USED_AGAIN,
  type EngineLink,
  type EnginePeerChange,
  type EnginePeerRow,
  type EnginePeerStore,
  type EngineWays,
  type EngineWaysOff
} from './store'
import { LINK_KIND, pairingLink, readTicket, sendLink, type TicketFacts } from './ticket'
import { cleanName, isStandIn, shortName, shownName } from '../../shared/netEngine/deviceNames'
import { parseRoute, routeClass } from '../../shared/netEngine/routes'

/** A route to an address on a tailnet (Tailscale's 100.64.0.0/10), or a loopback route a check maps to one. */
const tailnetRoute = (route: string): boolean => {
  const parsed = parseRoute(route)
  return !!parsed && (loopbackClass(route) ?? routeClass(parsed)) === 'tailnet'
}

/**
 * The points of the ceremony and of a removal where a test may stop this computer as a crash would (`crashAt`):
 * nothing after the point is written until the engine starts again.
 */
export type PairingStep =
  /** Joiner: the consent journal is written, `join` not sent. */
  | 'consented'
  /** Joiner: `join` answered (the host saved its grant), `joined` not written. */
  | 'join-replied'
  /** Joiner: `joined` written, `grant.add` not sent. */
  | 'joined'
  /** Joiner: `granted` written, `pairback` not sent. */
  | 'granted'
  /** Host: `enrolled` heard, its row not written. */
  | 'enrolled'
  /** Host: `pairback` heard, `peer.add` not sent. */
  | 'pairback'
  /** Either: the row is `removing`, `grant.remove` not sent. */
  | 'removing'
  /** Either: the server took it off the Mousse ID, the row is not marked so. */
  | 'left-account'
  /** Either: `grant.remove` answered, `peer.forget` not sent. */
  | 'grant-removed'
  /** Either: one direction's grant is journaled as revoking and no longer served, `grant.revoke_local` not sent. */
  | 'revoking'
  /** Either: this computer uses the device no more (its row is `in`, `forgetting`), `peer.forget` not sent. */
  | 'forgetting'
  /** Either: the other direction's level saved and `grant.add_connected` answered, its row not written. */
  | 'let-in'

export interface PairingPort {
  peers: EnginePeerStore
  sessions: EngineSessions
  helper(): EngineHelper | undefined
  /** Ends a pairing's Bridge work (§3.7); idempotent. */
  teardown(node: NodeId): void
  /** Ends only what this computer serves to `node` (its sessions here, their work); its own clients stay. */
  endServing?(node: NodeId): void
  /** Ends what runs here for `node` at once; its connections stay, so it can still be told why. */
  stopServing?(node: NodeId): void
  /** Says to `node` what holds here now (`ended`: the pairing is removed), and waits a moment: whether it heard. */
  told?(node: NodeId, ended?: boolean): Promise<boolean>
  /** Lifts the owner's block of `node`: its owner pairs with it again. */
  unblock?(node: NodeId): void
  /**
   * Saves the access the owner picked in Allow for `node` (none, for a new Mousse ID computer), before the helper's
   * grant serves it.
   */
  applyAccess?(node: NodeId, access: AccessPresetFields & { blocked?: boolean }): void
  /** Gives `to` the access of `from`, an earlier pairing of the same device (`EnginePeerStore.carryAccess`). */
  keepAccess?(from: NodeId, to: NodeId, byHand: boolean): void
  /** Grants were reconciled and committed: which rows are on the account (`source: 'account'`) may have changed. */
  grantsReconciled?(): void
  /** Whether a level is saved for `node` (a reservation alone is not one). */
  levelSaved?(node: NodeId): boolean
  /** Gives `to` the access saved under the reserved id `from`, when one was saved; nothing otherwise. */
  copyAccess?(from: NodeId, to: NodeId, byHand: boolean): void
  /** Gives `to` what every one of `from` allows, blocked when any of `from` or `blocks` is: the narrowest of each setting. */
  mergeAccess?(from: readonly NodeId[], to: NodeId, blocks?: readonly NodeId[]): void
  /** What `node` may do here now, for the role of a grant made for it (`grantRole`). */
  accessNow?(node: NodeId): Pick<AccessPresetFields, 'work'> & { blocked?: boolean }
  /** A row took a grant. */
  granted?(node: NodeId): void
  changed(): void
  /** A test stops this computer at `step` when this answers true. */
  crashAt?(step: PairingStep): boolean
  /**
   * The state of the SSH add request a grant's receipt names, if this computer knows it (1b §3.6): host recovery
   * leaves an open one's grant to its row and removes a removed one's.
   */
  sshRequest?(receipt: string): 'open' | 'done' | 'removed' | undefined
  /** The owner removed this pairing (Remove alone, never a pairing that ends or is replaced on its own). */
  ownerRemoved?(row: EnginePeerRow): void
  /** A removal finished (its grants gone, its peer forgotten): the SSH requests of that peer read `removed`. */
  removed?(row: EnginePeerRow): Promise<void>
  /** Runs a removal's steps under the lock its SSH prepares take for `endpoint` (§3.6); unset runs them as they are. */
  exclusive?<T>(endpoint: string, work: () => Promise<T>): Promise<T>
}

/** How Connect joins: the arrival the ticket came by and, for a Send link, what the owner approved and shares. */
export interface JoinOptions {
  arrival?: 'scan' | 'link'
  /**
   * An in-person ticket that came as a link (pasted, or opened from another app): the host's short device id the
   * person confirmed against the host's screen. The helper pairs it only when that id is the ticket's host's.
   */
  confirmed?: string
  /** This computer's tailnet and public routes the owner ticked under "Also share". */
  share?: string[]
  /**
   * "Also let <name> use this computer": false pairs one way (no grant here, no pairback). Unset is true, the
   * pairing both ways every caller made before one-way pairing.
   */
  back?: boolean
}

/** How often one join is asked for while another connection to that computer takes its place (`askJoin`). */
const JOIN_TRIES = 4
/** The helper's join errors after which a Send link cannot finish: its pending link goes (§3.6, §5.3). */
const LINK_ENDED = new Set([
  'attempts_exhausted',
  'pairing_failed',
  'invitation_invalid',
  'expired',
  'forbidden_address',
  'bad_ticket',
  'not_supported',
  'declined',
  'pairing_declined',
  'cancelled',
  'no_route',
  'forgotten'
])

const LINK_NOT_USED = "This link didn't work. Ask for a new one."
/** How many ended links keep their reason in the status: enough for every dialog that may still show one. */
const ENDED_LINKS_KEPT = 16
const LINK_DAMAGED = 'This link is damaged. Ask for a new one.'

/** What the joiner's dialog says when a Send link join ends, by the helper's reason. */
const LINK_TEXT: Record<string, string> = {
  attempts_exhausted: 'No tries left. Ask for a new link.',
  expired: 'This link has expired. Ask for a new one.',
  invitation_invalid: LINK_NOT_USED,
  pairing_failed:
    "That code didn't work. If you typed it exactly, the link may have been swapped; get a new one another way.",
  bad_ticket: LINK_DAMAGED,
  not_supported: LINK_DAMAGED,
  forgotten: 'Removed while joining.'
}

/** The first wait before a joiner's last step is tried again (`advance`); each one after it doubles. */
const CUT_OFF_RETRY_MS = 250

/** A row added over SSH runs its own steps (1b §3.6): 1a's ceremony, pairback and recovery skip it. */
const skipsCeremony = (row: EnginePeerRow): boolean => row.source === 'ssh'

export const fingerprintOf = (identity: string): string =>
  `sha256:${createHash('sha256')
    .update(/^[0-9a-f]+$/i.test(identity) ? Buffer.from(identity, 'hex') : Buffer.from(identity))
    .digest('hex')}`

/**
 * A computer's short device id: the first 8 bytes of its identity key's fingerprint, as 16 hex digits. Both computers
 * show it so a person can compare them (Pair with IP, and a pasted in-person link); the helper derives the same one.
 */
export const shortDeviceId = (identity: string): string => fingerprintOf(identity).slice('sha256:'.length).slice(0, 16)

/**
 * Pairing both ways (§5.1) and removal (§5.4) for one run of the engine: the host's invitations and approvals, the
 * joiner's journal (`consented` → `joined` → `granted` → `connected`), the host's `awaiting_pairback` rows, the
 * recovery of each state at the next start or connection, and the journaled removal with its tombstone.
 */
const ACCOUNT_STATUS_RETRY_MS = 1_000
const ACCOUNT_STATUS_MAX_RETRIES = 15

function sameActiveStatus(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined
): boolean {
  return (
    before?.state === 'active' &&
    after?.state === 'active' &&
    before.account === after.account &&
    before.epoch === after.epoch &&
    before.sequence === after.sequence &&
    before.notAfter === after.notAfter
  )
}

export class EnginePairing {
  /** Approvals the host's window has not answered, by request. */
  private readonly approvals = new Map<string, NetEngineInviteApproval>()
  /** The name each joiner gave in its approval, by invitation, for the row `enrolled` writes. */
  private readonly approvedNames = new Map<string, string>()
  /** Pairings whose last dial failed on a certificate outside its validity window, until they connect again. */
  private readonly outsideWindow = new Set<NodeId>()
  /** Pairings whose SSH login failed in a way only the owner can fix (§1.4): nothing dials them on its own. */
  private readonly parked = new Map<NodeId, NetEngineSshParked>()
  /** The step a pairing is running, so one runs at a time per pairing. */
  private readonly running = new Map<NodeId, Promise<void>>()
  /**
   * Connects whose `join` still waits on the helper: their `consented` rows, and the invitations of joins journaled
   * beside an older pairing. Neither a start's recovery nor a pairing's steps send that join again meanwhile.
   */
  private readonly joinsWaiting = { rows: new Set<NodeId>(), journals: new Set<string>() }
  /** The hosts of joins asked of the helper and not written yet, one entry for each. */
  private readonly joiningHosts: string[] = []
  /** The session features each caller's app said in its last `hello` here, this run. */
  private readonly callerFeatures = new Map<NodeId, string[]>()
  /** Removals under way, so one runs at a time per pairing and a second Remove joins it. */
  private readonly removals = new Map<NodeId, Promise<void>>()
  /** The devices being taken off the Mousse ID now, by key (`leaveAccount`). */
  private readonly leavings = new Map<string, Promise<boolean>>()
  private readonly waiters = new Set<() => void>()
  private readonly retries = new Map<NodeId, ReturnType<typeof setTimeout>>()
  /** How many times in a row the last step of a joiner's pairing failed (`advance`). */
  private readonly cutOff = new Map<NodeId, number>()
  /** Removals and stopped directions the helper has not finished, each tried again at its time. */
  private readonly endRetries = new Map<NodeId, ReturnType<typeof setTimeout>>()
  /** Unfinished joins, each ended at the time its invitation ends. */
  private readonly expiries = new Map<NodeId, ReturnType<typeof setTimeout>>()
  /** Endpoints that refused a dial and are being asked once more (`checkRefusal`). */
  private readonly checking = new Set<string>()
  /** Removed devices being told so over a connection now, by endpoint. */
  private readonly telling = new Map<string, { done: Promise<void>; hurry: AbortController }>()
  /** Send links this computer shows, by invitation: the code to read out and the tries left (§5.1). */
  private readonly linkInvites = new Map<string, NetEngineLinkInvite>()
  /**
   * Each shown link's tries before the attempt now running: the helper takes a try when an attempt starts and shows
   * the next code then, so a right code gives the try back.
   */
  private readonly triesBefore = new Map<string, number>()
  /** Send link joins running here, by invitation: whether the helper waits for the code (§5.3). */
  private readonly linkJoins = new Map<string, NetEngineLinkJoin>()
  /** Rows whose join did not finish and has no outcome yet: "Pairing didn't finish" (§5.4). */
  private readonly unfinished = new Set<NodeId>()
  /** Pair with IP invitations this computer shows, by invitation (pair-with-IP design §4); never with their code. */
  private readonly directInvites = new Map<string, NetEngineDirectInvite>()
  /** Each shown Pair with IP invitation's code, for its own dialog only, until it ends or lets a device in. */
  private readonly directCodes = new Map<string, string>()
  /**
   * Code-free pairing links (kind 1) this computer made, by invitation, with the link itself: open until used,
   * expired, revoked or the helper goes, whether or not a dialog shows them. The status lists them without the link.
   */
  private readonly openLinks = new Map<string, { uri: string; way?: NetEngineWay; expiresAt?: number }>()
  /** The code-free links that ended lately and why (`endedInvites`), oldest first. */
  private readonly endedLinks = new Map<string, string>()
  /** Joins of this computer that ended without pairing, by the other computer's key, until read or tried again. */
  private readonly notPaired = new Map<string, NetEngineEnded>()
  /** Invitations being made: each holds its place under the cap until its reply lands (or fails). */
  private reserving = 0
  /**
   * Invitations (not Pair with IP) whose request an answer is on its way for: another answer on the same invitation
   * is refused before it writes anything, so it never replaces the access the first one saved.
   */
  private readonly answering = new Set<string>()
  /** Wakes at the next expiry of an open invitation, so Active invites drops it then. */
  private expiryTimer: ReturnType<typeof setTimeout> | undefined
  private accountRetryTimer: ReturnType<typeof setTimeout> | undefined
  /** How often each removed device refused this computer when it was to tell it so (`tellOwed`). */
  private readonly refusedTelling = new Map<NodeId, number>()
  /** The next try to tell removed devices so (`tellOwed`). */
  private tellTimer: ReturnType<typeof setTimeout> | undefined
  private accountRetryAttempts = 0
  private accountRetryHelper: EngineHelper | undefined
  /**
   * Pair with IP grants being removed because the level picked for them could not be saved (`failClosed`): no row
   * is written for them meanwhile, whoever asks (the grant's commit, or a reconciliation an inbound stream started).
   */
  private readonly closing = new Set<string>()
  /** Pair with IP completions acknowledged (or being acknowledged) this run, by invitation: each once. */
  private readonly directAcks = new Map<string, Promise<void> | true>()
  /** Pair with IP joins run from here, by this computer's id for each. */
  private readonly directJoinList = new Map<string, NetEngineDirectJoin>()
  /** The join each `join.direct` request (by its id on the app channel) runs. */
  private readonly directRequests = new Map<number, string>()
  private nextDirectJoin = 1

  /** Stopped at a test's crash point: nothing more is written in this run. */
  private crashed = false
  private stopped = false

  constructor(private readonly port: PairingPort) {}

  stop(): void {
    this.stopped = true
    for (const timers of [this.retries, this.endRetries, this.expiries]) {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
    clearTimeout(this.expiryTimer)
    this.expiryTimer = undefined
    clearTimeout(this.tellTimer)
    this.clearAccountRetry()
    for (const wake of [...this.waiters]) wake()
  }

  private clearAccountRetry(): void {
    clearTimeout(this.accountRetryTimer)
    this.accountRetryTimer = undefined
    this.accountRetryAttempts = 0
    this.accountRetryHelper = undefined
  }

  private scheduleAccountRetry(helper: EngineHelper, continuing: boolean): void {
    if (this.stopped || this.crashed || this.port.helper() !== helper) return
    if (!continuing || this.accountRetryHelper !== helper) {
      this.clearAccountRetry()
      this.accountRetryHelper = helper
    }
    if (this.accountRetryTimer || this.accountRetryAttempts >= ACCOUNT_STATUS_MAX_RETRIES) return
    this.accountRetryAttempts += 1
    this.accountRetryTimer = setTimeout(() => {
      this.accountRetryTimer = undefined
      if (this.stopped || this.crashed || this.port.helper() !== helper) return
      void this.reconcileGrants(helper, false, false, true).catch(() => undefined)
    }, ACCOUNT_STATUS_RETRY_MS)
  }

  /**
   * The helper went away (it exits, or restarts after a Reach change). Its invitations and their prompts went with
   * it: the next helper knows none of them, so nothing here waits on one. Its Pair with IP joins stopped too; a
   * join it kept a record of comes back from the next helper's recovery as a join of its own; the join shown here
   * ends as "connection lost", which its own rejection, coming after this, does not replace. Allows whose device was
   * enrolled stay on disk (the grant is stored with the grant table): their commit still applies the level picked.
   */
  helperGone(): void {
    this.clearAccountRetry()
    this.approvals.clear()
    this.approvedNames.clear()
    this.openLinks.clear()
    this.answering.clear()
    try {
      this.port.peers.dropUnenrolledDirectChoices()
    } catch {
      // Their requests are gone with the helper: a kept one is never matched again.
    }
    this.directCodes.clear()
    for (const shown of this.directInvites.values()) if (!shown.ended) shown.ended = 'restarted'
    for (const running of this.directJoinList.values())
      if (!running.done && !running.error) {
        running.error = 'connection_lost'
        delete running.step
        delete running.cancelling
      }
    this.directRequests.clear()
    this.port.changed()
  }

  pendingApprovals(): NetEngineInviteApproval[] {
    return [...this.approvals.values()]
  }
  /** Send links this computer shows, without their codes: a code is never in the status. */
  links(): NetEngineLinkInvite[] {
    return [...this.linkInvites.values()].map((shown) => ({ ...shown, code: '' }))
  }
  /** Send link joins running here. */
  joins(): NetEngineLinkJoin[] {
    return [...this.linkJoins.values()].map((running) => ({ ...running }))
  }
  /** Pair with IP invitations this computer shows, without their codes. */
  directs(): NetEngineDirectInvite[] {
    return [...this.directInvites.values()].map((shown) => ({
      ...shown,
      addresses: [...shown.addresses],
      ...(shown.enrolled ? { enrolled: { ...shown.enrolled } } : {})
    }))
  }
  /**
   * Active invites: every invitation this computer made that is still open (a code-free link, or a Pair with IP code
   * not ended, not used and not expired), newest first, without its link or code. A Pair with IP code past its expiry
   * stays while a device's request on it waits for Allow (the helper keeps that request); a link ends at its expiry
   * with any request on it, as the helper ends it.
   */
  invites(now = Date.now()): NetEngineInvite[] {
    const asked = new Set([...this.approvals.values()].map((approval) => approval.invitation))
    const open = (expiresAt: number | undefined, invitation: string) =>
      expiresAt === undefined || expiresAt * 1000 > now || asked.has(invitation)
    const list: NetEngineInvite[] = []
    for (const [invitation, link] of this.openLinks)
      if (link.expiresAt === undefined || link.expiresAt * 1000 > now)
        list.push({
          invitation,
          kind: 'link',
          ...(link.way ? { way: link.way } : {}),
          ...(link.expiresAt !== undefined ? { expiresAt: link.expiresAt } : {})
        })
    for (const direct of this.directInvites.values())
      if (!direct.ended && !direct.enrolled && open(direct.expiresAt, direct.invitation))
        list.push({
          invitation: direct.invitation,
          kind: 'ip',
          way: direct.way,
          attemptsLeft: direct.attemptsLeft,
          ...(direct.expiresAt !== undefined ? { expiresAt: direct.expiresAt } : {})
        })
    return list.reverse()
  }

  /**
   * The code-free links that ended lately, newest last, with the helper's reason (`used`, `cancelled` when revoked,
   * `expired`, `pairing_declined`…): a dialog still showing one says how it ended. Kept for the last few only.
   */
  endedInvites(): Array<{ invitation: string; reason: string }> {
    return [...this.endedLinks].map(([invitation, reason]) => ({ invitation, reason }))
  }

  /** A code-free link ended: its reason is kept for `endedInvites`, the first one said winning. */
  private linkEnded(invitation: string, reason: string): void {
    if (this.endedLinks.has(invitation)) return
    this.endedLinks.set(invitation, reason)
    while (this.endedLinks.size > ENDED_LINKS_KEPT) this.endedLinks.delete(this.endedLinks.keys().next().value!)
  }

  /** The devices a join here ended without pairing, whose entry went with it. */
  unpaired(): NetEngineEnded[] {
    for (const endpoint of this.notPaired.keys()) if (this.port.peers.byEndpoint(endpoint)) this.notPaired.delete(endpoint)
    return [...this.notPaired.values()]
  }

  /** The owner read how the join with `node` ended. */
  dismissUnpaired(node: NodeId): void {
    for (const [endpoint, item] of this.notPaired) if (item.node === node) this.notPaired.delete(endpoint)
  }

  /** What Copy gives for an open invitation, for this computer's own windows only: its link, or its code. */
  inviteShare(invitation: string): { uri?: string; code?: string } {
    const link = this.openLinks.get(invitation)
    if (link) return { uri: link.uri }
    // A link with a code made by an older caller: its current code, here only (never in the status).
    const sent = this.linkInvites.get(invitation)
    if (sent) return sent.code && !sent.ended ? { code: sent.code } : {}
    const code = this.directCode(invitation)
    return code ? { code } : {}
  }

  /**
   * At most `maxOpenInvites` open at once, links and codes together, counting a Send link a caller still makes and
   * each invitation being made: one more asks to revoke one first. The place is held before the helper is asked and
   * given back once its reply landed (counted then as open) or failed, so two made at once never pass the cap.
   */
  private async inSlot<T>(make: () => Promise<T>): Promise<T> {
    const now = Date.now()
    const sendLinks = [...this.linkInvites.values()].filter(
      (shown) => !shown.ended && (shown.expiresAt === undefined || shown.expiresAt * 1000 > now)
    ).length
    if (this.invites(now).length + sendLinks + this.reserving >= engineLimits().maxOpenInvites)
      throw new NetError('bad_request', 'Too many open invites. Revoke one first.', {
        details: { reason: 'too_many' }
      })
    this.reserving += 1
    try {
      return await make()
    } finally {
      this.reserving -= 1
    }
  }

  /**
   * Drops the links that expired with nobody asking, and wakes again at the next expiry. Woken by its timer, it says
   * the list changed (a Pair with IP code that expired leaves it too).
   */
  private expireInvites(woken = false): void {
    clearTimeout(this.expiryTimer)
    this.expiryTimer = undefined
    if (this.stopped) return
    const now = Date.now()
    let dropped = false
    for (const [invitation, link] of this.openLinks)
      if (link.expiresAt !== undefined && link.expiresAt * 1000 <= now) {
        this.openLinks.delete(invitation)
        this.linkEnded(invitation, 'expired')
        dropped = true
      }
    const next = [
      ...[...this.openLinks.values()].map((link) => link.expiresAt),
      ...[...this.directInvites.values()].filter((item) => !item.ended && !item.enrolled).map((item) => item.expiresAt)
    ]
      .filter((at): at is number => at !== undefined && at * 1000 > now)
      .sort((a, b) => a - b)[0]
    if (next !== undefined) {
      this.expiryTimer = setTimeout(() => this.expireInvites(true), next * 1000 - now + 50)
      this.expiryTimer.unref?.()
    }
    if (dropped || woken) this.port.changed()
  }

  /** Pair with IP joins run from here, until their dialog dismissed how they ended. */
  directJoins(): NetEngineDirectJoin[] {
    return [...this.directJoinList.values()].map((running) => ({
      ...running,
      ...(running.done ? { done: { ...running.done } } : {})
    }))
  }
  /** A Send link join for this row is running (it may wait for the code). */
  linkJoining(node: NodeId): boolean {
    return [...this.linkJoins.values()].some((running) => running.node === node)
  }
  /** Its Send link did not finish: the row offers Retry while the ticket is valid, and Remove. */
  linkUnfinished(node: NodeId): boolean {
    return this.unfinished.has(node)
  }
  accepted(node: NodeId): boolean {
    return !this.port.peers.get(node)?.notAccepted
  }
  /** Whether an unfinished join may still be continued: its invitation has not ended. */
  linkValid(row: EnginePeerRow, now = Date.now()): boolean {
    if (row.state === 'ssh_requested')
      return ((row.ssh?.issuedAt ?? 0) + engineLimits().sshRequestMaxAgeSecs) * 1000 > now
    if (!row.link && !row.ticket) return false
    const expiresAt = row.link ? row.link.expiresAt : ticketExpiry(row.ticket)
    return expiresAt === undefined || expiresAt * 1000 > now
  }
  /** The other computer refuses this one: kept on the row until a connection it accepts is up. */
  private refused(node: NodeId): void {
    if (this.port.peers.serving(node)?.notAccepted !== undefined) return
    this.port.peers.advance(node, SERVING, { notAccepted: true })
  }
  /**
   * A dial was refused. The other computer may have been between two grants when it was asked: it takes the account's
   * away and gives the pairing its own back when this computer signs out. So it is asked once more, and only a second
   * refusal counts. The helper stops trying after a refusal, so this is also what connects the two again.
   *
   * Refused where this computer only uses the other one, nothing of the pairing is left: it ends, as when the other one
   * says so itself (`EngineAccess.stated`). That is final, so it is asked only once a grant that couldn't be made again
   * at first had its next try there (`retryEnd`).
   */
  private async checkRefusal(row: EnginePeerRow): Promise<void> {
    const ends = (other: EnginePeerRow) =>
      other.state === 'connected' && directionOf(other) === 'out' && other.source !== 'account'
    const refusedRows = () =>
      this.port.peers.all().filter((other) =>
        other.endpoint === row.endpoint && isServingState(other.state) && directionOf(other) !== 'in' && (!other.notAccepted || ends(other)))
    if (this.checking.has(row.endpoint) || !refusedRows().length) return
    this.checking.add(row.endpoint)
    try {
      if (refusedRows().some(ends)) await new Promise((resolve) => setTimeout(resolve, 2 * engineLimits().pairingRetryMs).unref?.())
      if (this.stopped || this.crashed || !refusedRows().length) return
      await this.helper().dial(row.endpoint, row.localId)
    } catch (error) {
      const refused = isRefusal(error)
      if (!refused && !isAwaitingAllow(error)) return
      // One the Mousse ID links is still linked: it is called again when it says it lets this one in, and with each
      // account list (`callAccountAgain`).
      for (const other of refusedRows())
        if (refused && ends(other)) this.endedByOther(other.localId, 'removed_there')
        else if (refused || other.source === 'account') this.refused(other.localId)
      this.port.changed()
    } finally {
      this.checking.delete(row.endpoint)
    }
  }
  private admitted(node: NodeId): void {
    if (this.port.peers.serving(node)?.notAccepted) this.port.peers.advance(node, SERVING, { notAccepted: null })
  }
  /** Its last dial failed on a certificate outside its window: either computer's clock may be wrong. */
  certificateWindow(node: NodeId): boolean {
    return this.outsideWindow.has(node)
  }
  /** Its SSH login failed in a way only the owner can fix, and nothing logs in again until the owner acts. */
  sshParked(node: NodeId): NetEngineSshParked | undefined {
    return this.parked.get(node)
  }
  /** A dial of it failed so (the helper's event, or Add over SSH's first dial): no step dials it on its own. */
  park(node: NodeId, why: NetEngineSshParked): void {
    this.parked.set(node, why)
    this.port.changed()
  }
  /** The owner acted (Retry, an address, a key trusted): it may be dialled again. */
  unpark(node: NodeId): void {
    if (this.parked.delete(node)) this.port.changed()
  }

  // ---------------------------------------------------------------- host: invitation and approval

  /**
   * Show QR: a new invitation, and the link its code holds (with `name`, this computer's, for the question). Send
   * link (`kind: 'link'`, §5.1): a kind-2 invitation, its `mousse://pair#` link with no name (only the ticket is
   * checked), and the code this computer shows, to be read out another way.
   */
  async invite(
    name: string | undefined,
    kind: 'link' | undefined,
    way: NetEngineWay,
    access?: AccessPresetFields
  ): Promise<{
    invitation: string
    uri: string
    expiresAt?: number
    code?: string
    attemptsLeft?: number
    ways?: NetEngineWay[]
  }> {
    // The way is the one the device comes in by to pair; once paired it may use every way this computer has on, except
    // the ones turned off for it.
    const wayFields = { way, role: grantRole(kind === 'link' ? access : undefined) }
    const ways = (answer: Record<string, unknown>): { ways: NetEngineWay[] } => {
      const listed = Array.isArray(answer.ways) ? answer.ways.filter(isNetEngineWay) : []
      return { ways: listed.length ? listed : [way] }
    }
    return this.inSlot(() => this.make(name, kind, way, access, wayFields, ways))
  }

  private async make(
    name: string | undefined,
    kind: 'link' | undefined,
    way: NetEngineWay,
    access: AccessPresetFields | undefined,
    wayFields: Record<string, unknown>,
    ways: (answer: Record<string, unknown>) => { ways: NetEngineWay[] }
  ): Promise<{
    invitation: string
    uri: string
    expiresAt?: number
    code?: string
    attemptsLeft?: number
    ways?: NetEngineWay[]
  }> {
    if (kind === 'link') {
      const answer = await this.helper().request('invite.create', { kind: 'link', ...wayFields })
      const ticket = String(answer.uri)
      const shown: NetEngineLinkInvite = {
        invitation: String(answer.invitation),
        code: String(answer.code ?? ''),
        attemptsLeft: typeof answer.attempts_left === 'number' ? answer.attempts_left : 3,
        ...(typeof answer.expires_at === 'number' ? { expiresAt: answer.expires_at } : {})
      }
      // A Send link has no Allow: the level picked with it is saved now, under the id its row will take, before
      // anyone has the link, so the device is served under it from its first call.
      if (access && this.port.applyAccess)
        try {
          this.port.applyAccess(this.port.peers.pendingAccess(shown.invitation), access)
        } catch (error) {
          await this.helper()
            .request('invite.cancel', { invitation: shown.invitation })
            .catch(() => undefined)
          throw error
        }
      this.linkInvites.set(shown.invitation, shown)
      this.port.changed()
      return { ...shown, uri: sendLink(ticket.slice(ticket.lastIndexOf('#') + 1)), ...ways(answer) }
    }
    const answer = await this.helper().request('invite.create', wayFields)
    const ticket = String(answer.uri)
    const made = {
      invitation: String(answer.invitation),
      uri: name ? pairingLink(ticket.slice(ticket.lastIndexOf('#') + 1), name) : ticket,
      ...(typeof answer.expires_at === 'number' ? { expiresAt: answer.expires_at } : {}),
      ...ways(answer)
    }
    // Open until used, expired or revoked, whatever happens to the window that showed it (Active invites).
    this.openLinks.set(made.invitation, {
      uri: made.uri,
      way,
      ...(made.expiresAt !== undefined ? { expiresAt: made.expiresAt } : {})
    })
    this.expireInvites()
    this.port.changed()
    return made
  }

  /**
   * Pair with IP (pair-with-IP design §4): a kind-3 invitation for one way (`lan` or `tailnet`), with no ticket. It
   * shows the way's first address (the others under it), the code to read out, the tries left and the expiry. The
   * code is in this reply only: the status lists the invitation without it.
   */
  async inviteDirect(way: 'lan' | 'tailnet'): Promise<NetEngineDirectInvite & { code: string }> {
    const helper = this.helper()
    return this.inSlot(async () => {
      const answer = await helper.request('invite.create', { kind: 'direct', way, role: grantRole() })
      const shown: NetEngineDirectInvite = {
        invitation: String(answer.invitation),
        way,
        address: String(answer.address ?? ''),
        addresses: Array.isArray(answer.addresses)
          ? answer.addresses.filter((item): item is string => typeof item === 'string')
          : [],
        attemptsLeft: typeof answer.attempts_left === 'number' ? answer.attempts_left : 0,
        ...(typeof answer.expires_at === 'number' ? { expiresAt: answer.expires_at } : {}),
        // The name the other computer may type instead of the IP, where networking dials names.
        ...(typeof answer.host_name === 'string' && answer.host_name ? { hostName: answer.host_name } : {})
      }
      const code = String(answer.code ?? '')
      this.directInvites.set(shown.invitation, shown)
      this.directCodes.set(shown.invitation, code)
      this.expireInvites()
      this.port.changed()
      return { ...shown, addresses: [...shown.addresses], code }
    })
  }

  /**
   * The code of a Pair with IP invitation this computer shows, for the dialog that shows it (opened again after its
   * window closed): never in the status. None once the invitation ended or let a device in.
   */
  directCode(invitation: string): string | undefined {
    return this.directCodes.get(invitation) || undefined
  }

  /**
   * Revoke (Cancel in a dialog, Revoke in Active invites): the invitation ends with any request on it. A window
   * closing ends nothing: an invitation stays open until it is used, expires or is revoked. It is forgotten here only
   * once the helper took the cancel: one the helper never got (its queue full, for one) stays listed, with its link
   * or code, so Revoke can be tried again.
   */
  async cancelInvite(invitation: string): Promise<void> {
    await this.helper().request('invite.cancel', { invitation })
    if (this.openLinks.has(invitation)) this.linkEnded(invitation, 'cancelled')
    this.linkInvites.delete(invitation)
    this.triesBefore.delete(invitation)
    this.directInvites.delete(invitation)
    this.directCodes.delete(invitation)
    this.openLinks.delete(invitation)
    this.dropChoices(invitation)
    for (const [request, approval] of this.approvals)
      if (approval.invitation === invitation) this.approvals.delete(request)
    this.port.changed()
  }

  /**
   * Devices whose access was picked in their own Allow, by invitation and identity: Devices need not say it is less than
   * before. Lost with a restart, which only says so once too often.
   */
  private readonly pickedFor = new Set<string>()

  /** Drops the Allows kept for invitation that enrolled nothing (its request ended). */
  private dropChoices(invitation: string): void {
    try {
      this.port.peers.dropUnenrolledDirectChoices(invitation)
    } catch {
      // A kept Allow whose request ended is never matched again.
    }
  }
  /**
   * The host's window answers "Let <name> use this computer?". Yes saves the grant (the helper does). The access the
   * owner picked is saved first, under the id its row will take, so nothing is ever served to it under a wider one.
   * A Pair with IP request is answered as its own: see `approveDirect`. The first answer claims the request before
   * anything is written: another for it (from a second window) is refused and changes nothing. Not now ends the
   * invitation at the helper, which says so (`invite.ended`).
   */
  async approve(request: string, yes: boolean, access?: AccessPresetFields): Promise<void> {
    const approval = this.approvals.get(request)
    if (approval?.kind === 'direct') return this.approveDirect(approval, yes, access)
    // By invitation: the level picked is saved under the id its invitation's device takes, one per invitation.
    const claim = approval?.invitation || request
    if (this.answering.has(claim))
      throw new NetError('bad_request', 'Answered already.', { details: { reason: 'answered' } })
    this.answering.add(claim)
    let allowed = false
    try {
      await this.answer(request, approval, yes, access)
      allowed = yes && !!approval
    } finally {
      // An Allow the helper took keeps the claim until the invitation ends (`invite.ended`): its device enrolls with
      // the level saved, and no later answer on that invitation saves another over it.
      if (!allowed) this.answering.delete(claim)
    }
    if (allowed && approval) {
      // It ended already (`invite.ended` came before this reply): nothing more to hold.
      if (!this.openLinks.has(approval.invitation)) this.answering.delete(claim)
      for (const [other, item] of this.approvals)
        if (item.invitation === approval.invitation) this.approvals.delete(other)
      this.port.changed()
    }
  }

  private async answer(
    request: string,
    approval: NetEngineInviteApproval | undefined,
    yes: boolean,
    access: AccessPresetFields | undefined
  ): Promise<void> {
    if (approval && yes) this.approvedNames.set(approval.invitation, approval.name)
    const known = approval?.identity && yes ? this.keptRow(approval.identity, approval.invitation) : undefined
    const role = this.roleOf(known?.localId, access ?? (approval?.identity && !known ? this.accessBefore(approval.identity) : undefined))
    if (approval?.identity && yes && access) this.pickedFor.add(`${approval.invitation} ${approval.identity}`)
    if (approval && yes && access && this.port.applyAccess) {
      const node = known?.localId ?? this.port.peers.pendingAccess(approval.invitation)
      try {
        this.port.applyAccess(node, access)
      } catch (error) {
        this.approvals.delete(request)
        await this.helper()
          .request('approval.answer', { request, yes: false })
          .catch(() => undefined)
        this.port.changed()
        throw error
      }
    }
    try {
      await this.helper().request('approval.answer', { request, yes, ...(yes ? { role } : {}) })
    } finally {
      this.approvals.delete(request)
      this.port.changed()
    }
  }

  /**
   * Allow or Not now on a Pair with IP request. Allow keeps its name and access on disk, by request id, before the
   * answer goes out (a write that fails sends nothing), so one device's level never reaches another and a restart
   * before its grant commits keeps it. The first Allow stands: another for the same request is refused here and
   * changes nothing. The level is applied only when the device's grant commits (`committed`). The request stays
   * until the helper ends it (`approval.ended`): allowed while its device is away, it reads "Waiting for <name> to
   * reconnect". An answer the helper refused for now (`paused`, a store failure) keeps the request; one it no longer
   * has (`stale`, `no_request`) drops it. Either way the Allow kept for it goes.
   */
  private async approveDirect(approval: NetEngineInviteApproval, yes: boolean, access?: AccessPresetFields): Promise<void> {
    const { request } = approval
    const { peers } = this.port
    if (yes && peers.directChoice(request))
      throw new NetError('bad_request', `Allowed already. Waiting for ${approval.name || 'the device'}.`, {
        details: { reason: 'answered' }
      })
    const known = yes && approval.identity ? peers.byEndpoint(approval.identity) : undefined
    const role = this.roleOf(known?.localId, access ?? (approval.identity ? this.accessBefore(approval.identity) : undefined))
    if (yes && access && approval.identity) this.pickedFor.add(`${approval.invitation} ${approval.identity}`)
    if (yes)
      peers.addDirectChoice({
        request,
        invitation: approval.invitation,
        identity: approval.identity ?? '',
        name: approval.name,
        ...(access ? { access } : {})
      })
    try {
      await this.helper().request('approval.answer', { request, yes, ...(yes ? { role } : {}) })
    } catch (error) {
      if (yes)
        try {
          peers.dropDirectChoice(request)
        } catch {
          // Dropped with its invitation's end.
        }
      const code = helperCode(error)
      if (code === 'stale' || code === 'no_request') this.approvals.delete(request)
      this.port.changed()
      throw error
    }
    // The helper's own `approval` or `approval.ended` may have come first.
    const now = this.approvals.get(request)
    if (!yes) this.approvals.delete(request)
    else if (now) now.decision = 'allowed'
    this.port.changed()
  }

  // ---------------------------------------------------------------- joiner: the ceremony

  /**
   * The joiner taps Connect: the consent journal is written first, then `join` (pinned), then the rest of the
   * ceremony runs. Resolves with the row once the host said yes and this computer recorded `joined`; the other
   * direction finishes on its own.
   */
  async join(link: string, options: JoinOptions = {}): Promise<EnginePeerRow> {
    const facts = readTicket(link)
    // A Send link goes through its code (§5.5).
    if (facts.kind === LINK_KIND) return this.joinLink(facts, options)
    // The helper and the journal take the ticket alone, without the link around it.
    const ticket = facts.fragment
    const helper = this.helper()
    // An in-person ticket that came as a link pairs only with its host's device id confirmed, and the helper checks
    // that id against the ticket. It is never passed off as a scan.
    const came =
      options.arrival === 'link'
        ? { arrival: 'link' as const, ...(options.confirmed ? { confirmed: options.confirmed } : {}) }
        : undefined
    // Checked here first too, so a link that would be refused writes nothing; the helper checks it again.
    if (came && came.confirmed?.replace(/[\s-]/g, '').toLowerCase() !== shortDeviceId(facts.host))
      throw new NetError(
        'bad_request',
        came.confirmed ? 'That isn’t the id of the computer in this link.' : 'Confirm the other computer’s id first.',
        { details: { reason: 'pairing_failed' } }
      )
    const { peers } = this.port
    await this.settled(facts.host)
    // Connect approves the ticket's destinations (§1.3); the ticked routes of this computer go in pairback.
    const approved = approvedHints(facts.routes)
    const back = options.back !== false
    const share = back ? (options.share ?? []) : []
    // How it came is kept with the ticket, so a join repeated at a start sends exactly this (`rejoin`).
    const arrival = {
      arrival: came ? ('link' as const) : ('scan' as const),
      confirmed: came?.confirmed ? came.confirmed.replace(/[\s-]/g, '').toLowerCase() : null
    }
    // An older pairing with that host (another receipt) is never this ceremony's row: it keeps serving until the join
    // is answered, then `joined` replaces it. A consent left unfinished, or this ceremony's own row, is taken up.
    const serving = peers.byEndpoint(facts.host)
    // This ceremony's own row: its consent journal, or a retry of this ceremony. A pairing that serves already is left
    // as it is until the join's outcome (rule 7): the join is journaled beside it instead, so a start resumes it.
    let row = serving && (serving.state === 'consented' || serving.receipt === facts.invitation) ? serving : undefined
    // No consent row beside a pairing that still serves: one serving row per device.
    if (!row && !serving)
      row = peers.add({
        endpoint: facts.host,
        fingerprint: fingerprintOf(facts.host),
        grant: '',
        name: facts.name ?? shortName(facts.host),
        state: 'consented',
        receipt: facts.invitation,
        invitation: facts.invitation,
        ticket,
        arrival: arrival.arrival,
        ...(arrival.confirmed ? { confirmed: arrival.confirmed } : {}),
        ...(approved.length ? { approved } : {}),
        ...(share.length ? { share } : {}),
        ...(back ? {} : { ways: 'out' as const, oneWay: true }),
        pairedAt: Date.now()
      })
    else if (row)
      row = peers.update(row.localId, {
        approved,
        share,
        ...joinWays(row, back),
        // A join left at `consented` is repeated with this ticket now, as it came.
        ...(row.state === 'consented' && !row.link ? { ticket, ...arrival } : {})
      })
    else if (serving)
      peers.journalJoin(facts.invitation, facts.host, serving.localId, { ticket, ...arrival, approved, share, back })
    this.port.changed()
    this.at('consented')
    const waiting = row ? this.joinsWaiting.rows : this.joinsWaiting.journals
    const key = row ? row.localId : facts.invitation
    waiting.add(key)
    this.joiningHosts.push(facts.host)
    try {
      const joined = await this.askJoin(joinFields(ticket, approved, came), () => !row || !!peers.serving(row.localId))
        .catch(async (error) => {
          // Refused, or that host was removed here: nothing to resume. Any other failure keeps the journal, as the
          // host may have let this computer in before the answer was lost.
          if (!row && (isRefusal(error) || isForgotten(error))) peers.dropJournal(facts.invitation)
          if (isForgotten(error)) throw removedWhileJoining()
          const proven = row && (await this.joinFailed(row, error))
          if (proven) return proven
          throw error
        })
      return this.joined(row, facts, joined, share, back, approved, row ? undefined : serving?.localId)
    } finally {
      // Until the answer moved the row on: a join that failed is the steps' and the next start's to repeat.
      waiting.delete(key)
      this.joiningHosts.splice(this.joiningHosts.indexOf(facts.host), 1)
    }
  }

  /**
   * `join` at the helper, asked again when that computer's older pairing got in its way (`path_replaced`): the helper
   * keeps one connection for each device, and its own try to reach that device again takes the join's place. Refused
   * there, that try is not repeated. An answer lost with the connection may be a pairing made: `already` is that one.
   */
  private async askJoin(fields: Record<string, unknown>, wanted: () => boolean): Promise<Record<string, unknown>> {
    for (let tries = 1; ; tries += 1) {
      try {
        const answer = await this.helper().request('join', fields, engineLimits().joinDeadlineMs)
        return tries > 1 ? { ...answer, already: false } : answer
      } catch (error) {
        if (helperCode(error) !== 'path_replaced' || tries >= JOIN_TRIES || this.stopped || this.crashed || !wanted()) throw error
      }
    }
  }

  /** Whether a new pairing with the device of `row` is being joined now. Pair with IP names no device before it ends. */
  private joining(row: EnginePeerRow): boolean {
    return (
      this.joiningHosts.includes(row.endpoint) ||
      this.linkJoining(row.localId) ||
      [...this.directJoinList.values()].some((running) => !running.done && !running.error)
    )
  }

  /**
   * A join's outcome, the same for every way of joining (a QR code here, Pair with IP through `directRow`; a Send link's
   * in `linkPaired`): `docs/plans/computer-ids.md`, "Enrollments", rule 7. "Already paired" (`joined.already`): the host
   * let this computer in on its live grant and enrolled nothing, so nothing changes here either. Otherwise a ceremony ran
   * there: this ceremony's own row moves on (its consent journal, or a pairing that gains this direction), or an older
   * pairing with that host is replaced by a fresh row in one write (`replaceWith`), with the join's journal. A
   * pairing goes on instead when it lets the host in and this ceremony takes nothing of that away (`staysLetIn`): what
   * the Mousse ID lets in is not a ceremony's to end, and Pair with IP never asks about it.
   */
  private joined(
    row: EnginePeerRow | undefined,
    facts: { host: string; invitation: string },
    joined: Record<string, unknown>,
    share: string[] = [],
    /**
     * Whether this ceremony lets the host in here too; left out, a row taken up keeps the setting it has. `stays`: the
     * owner was not asked, so the host may do here what it could.
     */
    back?: boolean | 'stays',
    approved?: string[],
    /** The older pairing the join was journaled beside, when it was. */
    journaledOlder?: NodeId
  ): EnginePeerRow {
    this.at('join-replied')
    if (row) this.unfinished.delete(row.localId)
    const identity = typeof joined.identity === 'string' ? joined.identity : facts.host
    const name = typeof joined.name === 'string' && joined.name ? joined.name : shortName(identity)
    const { peers } = this.port
    // The row this join wrote or found was removed while the join ran: the removal stands.
    const now = row && peers.get(row.localId)
    if (row && (!now || !isServingState(now.state))) throw removedWhileJoining()
    // The pairing the join was journaled beside was removed here (or replaced) while the join ran: the removal stands,
    // and no row is written for a late answer. One the other side ended is over for good: this ceremony's row is new.
    const over = !!journaledOlder && !peers.serving(journaledOlder)
    if (over && !peers.get(journaledOlder!)?.ended) {
      peers.dropJournal(facts.invitation)
      throw removedWhileJoining()
    }
    const older = row ? undefined : journaledOlder && !over ? peers.serving(journaledOlder) : peers.byEndpoint(identity)
    const both = back === undefined || back === true
    if (older && joined.already === true) {
      peers.dropJournal(facts.invitation)
      return older
    }
    const ceremony = {
      state: 'joined' as const,
      endpoint: identity,
      name,
      receipt: facts.invitation,
      invitation: facts.invitation
    }
    let saved: EnginePeerRow
    let replaced = false
    if (row && now) {
      // A row of an earlier pairing with this host (it removed this computer, then let it in again) replays its
      // grant and its pairback too: the host's new row waits for them.
      // A ceremony that says which ways it goes (Pair with IP taking up a QR code's consent) sets them on the row.
      saved = peers.update(row.localId, {
        ...ceremony,
        ...(back === undefined ? {} : joinWays(now, both)),
        ticket: null,
        arrival: null,
        confirmed: null
      })!
    } else if (older && ((older.ways === 'in' && !older.source) || (!both && staysLetIn(older, back === 'stays')))) {
      // A pairing with only the other direction gains this one: the same pairing, both ways now.
      saved = peers.update(older.localId, {
        ...ceremony,
        ...joinWays(older, both),
        ...madeByHand(older, both),
        ...(approved ? { approved } : {}),
        share
      })!
      peers.dropJournal(facts.invitation)
    } else {
      // A fresh row; an older pairing with that host stops serving in the same write. It keeps the access the owner
      // gave that device, and the routes (its addresses, an SSH route).
      saved = peers.replaceWith(
        older?.localId,
        {
          ...ceremony,
          fingerprint: fingerprintOf(identity),
          grant: '',
          ...(approved?.length ? { approved } : {}),
          ...(share.length ? { share } : {}),
          ...(both ? {} : { ways: 'out' as const, oneWay: true }),
          ...(older?.addresses?.length ? { addresses: older.addresses } : {}),
          ...(older?.ssh ? { ssh: older.ssh } : {}),
          pairedAt: Date.now()
        },
        { journal: facts.invitation }
      )
      if (older) {
        this.retired(older)
        replaced = true
      }
    }
    // Its owner pairs with it again: a block from before ends, unless it is let in here already and this ceremony is
    // only about using it.
    if (both || saved.grant === '') this.port.unblock?.(saved.localId)
    this.helper().claim(identity)
    // The replaced pairing's connections belong to this row now.
    if (replaced) this.helper().reattach(identity, true)
    this.port.changed()
    void this.advance(saved.localId)
    return saved
  }

  /**
   * A join that failed. One the helper will never finish (declined, cancelled, used up, expired) leaves nothing: its row
   * goes, unless the host admits this computer, which proves it let it in before the answer was lost (answered as the
   * join's outcome then). Any other failure keeps the row as "Pairing didn't finish", tried again until its invitation
   * ends.
   */
  private async joinFailed(row: EnginePeerRow, error: unknown): Promise<Record<string, unknown> | undefined> {
    if (this.stopped || this.crashed) return undefined
    const node = row.localId
    const over = isRefusal(error) || isJoinEnded(error) || !this.linkValid(row)
    if (!isRefusal(error)) {
      const admitted = await this.helper().dial(row.endpoint, node).then(
        () => true,
        () => false
      )
      if (this.stopped || this.crashed) return undefined
      if (admitted) return { identity: row.endpoint, name: row.name }
    }
    if (this.port.peers.get(node)?.state !== 'consented') return undefined
    if (over) this.forgetUnpaired(node, helperCode(error))
    if (this.port.peers.get(node)?.state === 'consented') {
      this.unfinished.add(node)
      this.endAtExpiry(node)
      this.retryLater(node)
    } else this.unfinished.delete(node)
    this.port.changed()
    return undefined
  }

  /**
   * A join ended without pairing (`code`: the helper's reason): its row goes, or is the pairing the other side ended
   * again. The page listed that row, so why it left is kept for it.
   */
  private forgetUnpaired(node: NodeId, code?: string): void {
    const row = this.port.peers.get(node)
    this.port.peers.forgetUnpaired(node)
    if (row) {
      this.notPaired.delete(row.endpoint)
      this.notPaired.set(row.endpoint, { node, name: row.name, at: Date.now(), why: unpairedWhy(code) })
      while (this.notPaired.size > ENDED_LINKS_KEPT) this.notPaired.delete(this.notPaired.keys().next().value!)
    }
    if (this.port.peers.get(node)?.state === 'removing') void this.endAgain(node)
  }

  /** An unfinished join is looked at again when its invitation ends, which ends it (`joinFailed`). */
  private endAtExpiry(node: NodeId): void {
    if (this.expiries.has(node) || this.stopped || this.crashed) return
    const row = this.port.peers.get(node)
    const expiresAt = row?.link ? row.link.expiresAt : ticketExpiry(row?.ticket)
    if (expiresAt === undefined || expiresAt * 1000 <= Date.now()) return
    const timer = setTimeout(
      () => {
        this.expiries.delete(node)
        if (!this.stopped && !this.crashed) void this.advance(node)
      },
      Math.min(Math.max(0, expiresAt * 1000 - Date.now()) + 50, 2 ** 31 - 1)
    )
    timer.unref?.()
    this.expiries.set(node, timer)
  }

  /** Runs a pairing's next steps unless they run already; failures wait for the next connection or retry. */
  advance(node: NodeId): Promise<void> {
    const held = this.running.get(node)
    if (held) return held
    const run = this.steps(node)
      .then(() => void this.cutOff.delete(node))
      .catch((error) => {
        if (this.crashed || this.stopped) return
        if (isRefusal(error)) {
          this.refused(node)
          return this.retryLater(node)
        }
        // Both computers dial and settle their access right after the pairing, which can cut off its last step: that one
        // is asked again soon, then less often.
        const cuts = this.port.peers.get(node)?.state === 'granted' ? (this.cutOff.get(node) ?? 0) : undefined
        if (cuts === undefined) return this.retryLater(node)
        this.cutOff.set(node, cuts + 1)
        this.retryLater(node, CUT_OFF_RETRY_MS * 2 ** Math.min(cuts, 10))
      })
      .finally(() => this.running.delete(node))
    this.running.set(node, run)
    return run
  }

  private async steps(node: NodeId): Promise<void> {
    const { peers } = this.port
    for (;;) {
      this.alive()
      const linked = this.linkRow(node)
      if (!linked) return
      if (linked.link?.pending) {
        await this.recoverLink(linked)
        if (peers.get(node)?.link?.pending) return
        continue
      }
      // A Send link's row is never joined from a pin (§5.4): only its own outcome moves it.
      if (linked.state === 'consented' && linked.link) return
      const found = peers.serving(node)
      if (!found || skipsCeremony(found)) return
      // The control lets 1a's ceremony take an SSH row as one of its own: B pinned and granted reads as granted.
      const row =
        found.source === 'ssh' && found.state === 'ssh_granted'
          ? { ...found, state: 'granted' as const }
          : found
      if (row.state === 'consented') {
        // Its Connect's own join still waits: that answer moves the row on.
        if (this.joinsWaiting.rows.has(node)) return
        await this.rejoin(row)
        if (peers.get(node)?.state === 'consented') return
        continue
      }
      if (row.state === 'joined' && row.oneWay) {
        // One way: Connect let nothing back in, so no grant is made and no pairback is sent. A grant this computer
        // gave the host before stays: then it is both ways, as it was.
        this.at('joined')
        // Once this computer holds a record of its own of a computer the account links, its helper ends what the
        // account's link let in: the pairing lets it in itself from here.
        const grant = row.accountOnly ? await this.grantBack(row) : row.grant
        this.alive()
        if (!peers.advance(node, ['joined'], {
          state: 'connected',
          grant,
          oneWay: null,
          notAccepted: null,
          ways: grant === '' ? 'out' : null
        }))
          return
        if (grant !== row.grant) this.port.granted?.(node)
        this.port.changed()
        await this.dial(row).catch(() => undefined)
        return
      }
      if (row.state === 'joined') {
        this.at('joined')
        const grant = await this.grantBack(row)
        this.alive()
        // A removal that started meanwhile waits for this step, then revokes the grant: nothing is written here.
        if (!peers.advance(node, ['joined'], { grant, state: 'granted' })) return
        this.port.changed()
        continue
      }
      if (row.state === 'granted') {
        this.at('granted')
        this.port.granted?.(node)
        await this.waitOnline(node, engineLimits().pairbackDeadlineMs, () => this.dial(row))
        this.alive()
        // Its LAN routes, and only the ticked ones of the rest (§1.3).
        const routes = pairbackRoutes(this.helper().info, row.share ?? [])
        await this.port.sessions.client(node).pairback({
          routes,
          ...(row.receipt ? { receipt: row.receipt } : {})
        })
        this.alive()
        // Both ways now, whatever single direction the row had before.
        peers.advance(node, ['granted'], { state: 'connected', ways: null, notAccepted: null })
        this.port.changed()
        return
      }
      return
    }
  }

  /**
   * The row a ceremony with `receipt` takes up: its own (a retry with the same receipt resumes it), or a consent left
   * unfinished. An older pairing (another receipt, past its consent) is none: `replace` retires it.
   */
  private ceremonyRow(
    row: EnginePeerRow | undefined,
    receipt: string | undefined,
    /** The direction this ceremony gives this side: `out`, this computer uses the device (a join); `in`, it is let in. */
    adds: EngineWays
  ): EnginePeerRow | undefined {
    if (!row || !isServingState(row.state)) return undefined
    if (receipt !== undefined && row.receipt === receipt) return row
    if (row.state === 'consented') return row
    // A pairing with only the other direction gains this one: the same pairing, both ways now, not a re-pair.
    if (row.ways !== undefined && row.ways !== adds) return row
    // A computer added over SSH that this one joins keeps its row (its conversion is the host's, in `letIn`).
    if (adds === 'out' && row.source === 'ssh') return row
    return undefined
  }

  /**
   * The row a device let in with `receipt` keeps: this ceremony's own, a joiner's row running its own ceremony, or a
   * pairing gaining this direction. None when the let-in makes a new row: an older pairing it replaces, or a computer
   * added over SSH that converts (`letIn`). Where the level picked for the let-in goes until its grant commits.
   */
  private keptRow(identity: string, receipt: string | undefined): EnginePeerRow | undefined {
    const existing = this.port.peers.byEndpoint(identity)
    if (!existing || existing.source === 'ssh') return undefined
    if ((existing.state === 'awaiting_pairback' || existing.state === 'connected') && !this.ceremonyRow(existing, receipt, 'in'))
      return undefined
    return existing
  }

  /** `joined`: the grant the host holds here (`grant.add`, idempotent; a save that failed is repeated once). */
  private async grantBack(row: EnginePeerRow): Promise<string> {
    // An older pairing's grant for that endpoint goes first, or `grant.add` hands it back to this ceremony. A removal
    // that fails stops this step (it is tried again later); it never goes on to take the old grant.
    for (const old of this.port.peers.inState('replaced'))
      if (old.endpoint === row.endpoint) await this.finishReplaced(old)
    // So does the grant of the pairing the other side ended, whose row this one took up.
    await this.finishOldGrant(row.localId)
    const role = this.roleOf(row.localId)
    const fields = {
      identity: row.endpoint,
      name: row.name,
      ...(row.receipt ? { receipt: row.receipt } : {}),
      role,
      ways: allowedWays(row.waysOff)
    }
    let answer: Record<string, unknown>
    try {
      answer = await this.helper().request('grant.add', fields)
    } catch (error) {
      if (helperCode(error) !== 'store_failed') throw error
      answer = await this.helper().request('grant.add', fields)
    }
    if (typeof answer.grant !== 'number' && typeof answer.grant !== 'string')
      throw new NetError('internal', 'The helper named no grant.')
    return String(answer.grant)
  }

  /**
   * `consented` at a start (§5.1 recovery): the join is repeated with the stored ticket, pinned; a host that has
   * this computer's grant already answers at once. When the ticket no longer joins, a connection to the host as an
   * ordinary caller proves the grant too.
   */
  private async rejoin(row: EnginePeerRow): Promise<void> {
    // Nothing to repeat: only the host's own word that it let this computer in continues it.
    if (!row.ticket) {
      const proven = await this.joinFailed(row, undefined)
      if (proven) this.joined(this.port.peers.get(row.localId), { host: row.endpoint, invitation: row.receipt ?? '' }, proven)
      return
    }
    const facts = readTicket(row.ticket)
    let joined: Record<string, unknown>
    // Repeated as it came: a pasted ticket with the id the person confirmed, a scan as a scan. A pasted one is never
    // repeated as a scan.
    const came =
      row.arrival === 'link'
        ? { arrival: 'link' as const, ...(row.confirmed ? { confirmed: row.confirmed } : {}) }
        : undefined
    try {
      joined = await this.askJoin(
        joinFields(row.ticket, row.approved ?? [], came),
        () => !!this.port.peers.serving(row.localId)
      )
    } catch (error) {
      // The host was removed here while the join ran: the removal stands, and nothing dials it.
      if (isForgotten(error)) throw removedWhileJoining()
      this.alive()
      // The host may hold this computer's grant already: a dial it admits proves it.
      const proven = await this.joinFailed(row, error)
      if (!proven) return
      joined = proven
    }
    this.alive()
    this.joined(this.port.peers.get(row.localId), facts, joined)
  }

  // ---------------------------------------------------------------- joiner: Send link (§5.3)

  /**
   * Connect on a Send link: the consent journal holds the link (its ticket hash, the approved destinations and the
   * routes to share) before `join` is sent. A computer this one knows another way (added over SSH) keeps its row as
   * it is, with the link beside it as pending. The join waits while the owner types the code; only a `PAIRED` for
   * this ticket moves the row on, so an "already paired" answer (existing access) grants nothing back (§3.6).
   */
  private async joinLink(facts: TicketFacts, options: JoinOptions): Promise<EnginePeerRow> {
    if (facts.expiresAt !== undefined && facts.expiresAt * 1000 <= Date.now())
      throw linkError('expired')
    this.helper()
    // Connect approves the ticket's destinations (§1.3), as for a scanned code.
    const link: EngineLink = {
      ticket: facts.fragment,
      ticketHash: facts.hash,
      invitation: facts.invitation,
      approved: approvedHints(facts.routes),
      share: options.back === false ? [] : [...new Set(options.share ?? [])],
      ...(facts.expiresAt !== undefined ? { expiresAt: facts.expiresAt } : {}),
      pending: true,
      ...(options.back === false ? { oneWay: true } : {})
    }
    if (this.linkJoins.has(facts.invitation))
      throw new NetError('bad_request', 'This link is being joined already.', {
        details: { reason: 'busy' }
      })
    const { peers } = this.port
    await this.settled(facts.host)
    if (this.linkJoins.has(facts.invitation))
      throw new NetError('bad_request', 'This link is being joined already.', { details: { reason: 'busy' } })
    const known = this.linkRow(undefined, facts.host)
    const row = known
      ? peers.update(known.localId, { link })!
      : peers.add({
          endpoint: facts.host,
          fingerprint: fingerprintOf(facts.host),
          grant: '',
          name: shortName(facts.host),
          state: 'consented',
          receipt: facts.invitation,
          invitation: facts.invitation,
          ticket: facts.fragment,
          link,
          pairedAt: Date.now()
        })
    this.unfinished.delete(row.localId)
    this.port.changed()
    this.at('consented')
    return this.runLink(row.localId, link)
  }

  /** The join of a Send link, first or repeated (a restart, Retry): the stored lists go with it. */
  private async runLink(node: NodeId, link: EngineLink): Promise<EnginePeerRow> {
    const running: NetEngineLinkJoin = { invitation: link.invitation, node, needsCode: false }
    this.linkJoins.set(link.invitation, running)
    this.port.changed()
    let answer: Record<string, unknown>
    try {
      answer = await this.askJoin({ ticket: link.ticket, arrival: 'link', approved: link.approved }, () => {
        const row = this.port.peers.get(node)
        return !!row && (isServingState(row.state) || !!row.ended)
      })
    } catch (error) {
      const code = helperCode(error)
      if (!this.crashed && !this.stopped) {
        if (code && LINK_ENDED.has(code)) this.dropLink(node, code)
        else if (this.port.peers.get(node)?.link?.pending) {
          this.unfinished.add(node)
          this.endAtExpiry(node)
        }
      }
      if (code && (LINK_ENDED.has(code) || code in LINK_TEXT)) throw linkError(code)
      throw error
    } finally {
      if (this.linkJoins.get(link.invitation) === running) this.linkJoins.delete(link.invitation)
      this.port.changed()
    }
    this.alive()
    // "Already paired": the host lets this computer in already (an SSH add, say). That is existing access, not
    // this ticket's pairing: no row moves and nothing is granted back (§3.6).
    if (answer.already === true) {
      this.dropLink(node)
      this.port.changed()
      throw linkError('already')
    }
    return this.linkPaired(node, link, answer)
  }

  /**
   * The helper reported this ticket's `PAIRED` (the join's answer, or `join.status`'s `done`): the row is `joined`
   * (a row added over SSH converts and keeps its addresses), the helper may drop its completion record, and 1a's
   * pairing goes on, with the link's `share` list for pairback.
   */
  private linkPaired(
    node: NodeId,
    link: EngineLink,
    paired: Record<string, unknown>
  ): EnginePeerRow {
    this.at('join-replied')
    const { peers } = this.port
    const now = peers.get(node)
    // Removed here while joining, or a late completion of a row another ceremony replaced meanwhile: nothing is written.
    // A pairing the other side ended meanwhile is over for good: this ceremony's row is new.
    const over = !!now && !isServingState(now.state)
    if (!now || (over && !now.ended)) throw removedWhileJoining()
    const identity = typeof paired.identity === 'string' ? paired.identity : now.endpoint
    const name = typeof paired.name === 'string' && paired.name ? paired.name : shortName(identity)
    // The link was journaled beside an older pairing with that computer (one added over SSH too): this ceremony replaces
    // it with a fresh row in one write (rule 7), keeping the access and the routes the owner gave it. A pairing with only the other
    // direction gains this one instead, in place.
    const older = !over && now.state !== 'consented' && !(now.ways === 'in' && !now.source) && !(link.oneWay && staysLetIn(now))
    if (older || over) {
      const fresh = peers.replaceWith(over ? undefined : now.localId, {
        state: 'joined',
        endpoint: identity,
        fingerprint: fingerprintOf(identity),
        grant: '',
        name,
        receipt: link.invitation,
        invitation: link.invitation,
        ...(link.approved.length ? { approved: link.approved } : {}),
        ...(link.share.length ? { share: link.share } : {}),
        ...(link.oneWay ? { ways: 'out' as const, oneWay: true } : {}),
        ...(now.addresses?.length ? { addresses: now.addresses } : {}),
        ...(now.ssh ? { ssh: now.ssh } : {}),
        pairedAt: Date.now()
      })
      this.port.unblock?.(fresh.localId)
      if (!over) this.retired(now)
      this.unfinished.delete(node)
      void this.helper()
        .request('join.ack', { ticket_hash: link.ticketHash })
        .catch(() => undefined)
      this.helper().claim(identity)
      this.helper().reattach(identity, true)
      this.port.changed()
      void this.advance(fresh.localId)
      return fresh
    }
    // A consent row, or a pairing gaining this direction: the link's lists become the row's, so a repeated grant-back
    // and pairback use them as 1a's do.
    const saved = peers.update(node, {
      state: 'joined',
      source: null,
      ...madeByHand(now, !link.oneWay),
      endpoint: identity,
      name,
      receipt: link.invitation,
      invitation: link.invitation,
      ticket: null,
      arrival: null,
      confirmed: null,
      approved: link.approved,
      share: link.share,
      link: null,
      // One way only while nothing lets that computer in here already (a row added over SSH, say).
      ways: link.oneWay && now.grant === '' ? 'out' : now.ways === 'out' ? null : (now.ways ?? null),
      oneWay: link.oneWay ? true : null,
      // A new pairing starts with the ways it was made with, all of them on.
      waysOff: null,
      ...USED_AGAIN
    })!
    if (!link.oneWay || saved.grant === '') this.port.unblock?.(node)
    this.unfinished.delete(node)
    void this.helper()
      .request('join.ack', { ticket_hash: link.ticketHash })
      .catch(() => undefined)
    this.helper().claim(identity)
    this.port.changed()
    void this.advance(node)
    return saved
  }

  /**
   * A row with a pending Send link at a start (§5.4), by that ticket's hash only: `done` → `joined`; a pending
   * outcome → the join again with the stored lists; otherwise "Pairing didn't finish". A pin the helper holds
   * promotes nothing.
   */
  private async recoverLink(row: EnginePeerRow): Promise<void> {
    const link = row.link!
    if (this.linkJoins.has(link.invitation)) return
    let status: Record<string, unknown> = {}
    try {
      status = await this.helper().request('join.status', { ticket_hash: link.ticketHash })
    } catch (error) {
      // A helper that does not know `join.status` (1.0) has no outcome to give.
      if (helperCode(error) === undefined) throw error
    }
    this.alive()
    const done = status.done
    if (done && typeof done === 'object') {
      this.linkPaired(row.localId, link, done as Record<string, unknown>)
      return
    }
    if (status.pending === true) {
      await this.runLink(row.localId, link).catch(() => undefined)
      return
    }
    const valid = link.expiresAt === undefined || link.expiresAt * 1000 > Date.now()
    // Nothing is left of a link that can no longer finish: a row it made goes, one added another way stays without it.
    if (!valid) this.dropLink(row.localId)
    else {
      this.unfinished.add(row.localId)
      this.endAtExpiry(row.localId)
    }
    this.port.changed()
  }

  /** Retry on "Pairing didn't finish": the join again with the stored lists, while the ticket is valid. */
  async retryLink(node: NodeId): Promise<EnginePeerRow> {
    const row = this.port.peers.get(node)
    if (!row?.link?.pending) throw new NetError('bad_request', 'Nothing to retry.')
    if (row.link.expiresAt !== undefined && row.link.expiresAt * 1000 <= Date.now())
      throw linkError('expired')
    this.unfinished.delete(node)
    return this.runLink(node, row.link)
  }

  /** The code the owner typed for a Send link join (`join.code`); a malformed one is no attempt. */
  async submitCode(invitation: string, code: string): Promise<void> {
    try {
      await this.helper().request('join.code', { invitation, code })
    } catch (error) {
      if (helperCode(error) === 'bad_code')
        throw new NetError('bad_request', 'Type the six digits.', {
          details: { reason: 'bad_code' }
        })
      throw error
    }
    const running = this.linkJoins.get(invitation)
    if (running) {
      running.needsCode = false
      running.wrong = false
      this.port.changed()
    }
  }

  /** The link's ending left nothing to pair: a row it made goes; a row there before keeps all but the link. */
  private dropLink(node: NodeId, code?: string): void {
    const { peers } = this.port
    this.unfinished.delete(node)
    const row = peers.get(node)
    if (!row?.link) return
    if (row.state === 'consented' && row.grant === '') this.forgetUnpaired(node, code)
    else peers.update(node, { link: null })
  }

  /** A row a Send link may use: one serving (one added over SSH included). */
  private linkRow(node?: NodeId, endpoint?: string): EnginePeerRow | undefined {
    const usable = (row: EnginePeerRow): boolean => isServingState(row.state)
    if (node !== undefined) {
      const row = this.port.peers.get(node)
      return row && usable(row) ? row : undefined
    }
    return this.port.peers.all().find((row) => row.endpoint === endpoint && usable(row))
  }

  // ---------------------------------------------------------------- joiner: Pair with IP (pair-with-IP design §4)

  /**
   * Connect on Pair with IP: the address and the code typed. The join runs on its own; its steps, and how it ended,
   * show in `directJoins()` under the id this returns. The code goes to the helper in its canonical form and is kept
   * nowhere here. Like a QR code's Connect with "Also let" off, this computer only uses the other one.
   */
  joinDirect(address: string, typed: string): string {
    const helper = this.helper()
    const code = directCode(typed)
    if (!code)
      throw new NetError('bad_request', 'Type the 12-character code.', { details: { reason: 'bad_code' } })
    const join = `direct-${this.nextDirectJoin++}`
    this.directJoinList.set(join, { join, address, step: 'connecting' })
    this.port.changed()
    let id: number | undefined
    void helper
      .requestWithId('join.direct', { address, code }, engineLimits().joinDeadlineMs, (sent) => {
        id = sent
        this.directRequests.set(sent, join)
      })
      .then(
        (answer) => this.directPaired(join, answer),
        (error) => this.directEnded(join, error)
      )
      .finally(() => {
        if (id !== undefined) this.directRequests.delete(id)
      })
    return join
  }

  /**
   * Cancel on a Pair with IP join (`join.direct.cancel`): answered once the helper stored it; the join itself then
   * ends `cancelled`. A join that has no flow yet is cancelled as soon as the helper names one.
   */
  async cancelDirect(join: string): Promise<void> {
    const running = this.directJoinList.get(join)
    if (!running || running.done || running.error) return
    running.cancelling = true
    this.port.changed()
    if (!running.flow) return
    await this.sendCancel(running)
  }

  private async sendCancel(running: NetEngineDirectJoin): Promise<void> {
    try {
      await this.helper().request('join.direct.cancel', { flow: running.flow })
    } catch (error) {
      // `no_join`: it ended, or paired first; its own answer says which.
      if (helperCode(error) !== 'no_join') {
        running.cancelling = false
        this.port.changed()
        throw error
      }
    }
  }

  /** The dialog has shown how a Pair with IP join ended: it goes. A join still running stays. */
  dismissDirect(join: string): void {
    const running = this.directJoinList.get(join)
    if (!running || (!running.done && !running.error)) return
    this.directJoinList.delete(join)
    this.port.changed()
  }

  /** The join a `join.progress` or `join.direct.ended` names: by its request, else by its flow, else a new one. */
  private directJoinOf(event: Record<string, unknown>): NetEngineDirectJoin | undefined {
    const flow = typeof event.flow === 'string' ? event.flow : undefined
    if (!flow) return undefined
    const byRequest =
      typeof event.request === 'number' ? this.directJoinList.get(this.directRequests.get(event.request) ?? '') : undefined
    const byFlow = [...this.directJoinList.values()].find((item) => item.flow === flow && !item.done && !item.error)
    // A join typed here took over a flow the helper resumed at startup: one entry stays.
    if (byRequest && byFlow && byFlow !== byRequest) this.directJoinList.delete(byFlow.join)
    let running = byRequest ?? byFlow
    if (!running) {
      running = { join: `direct-${this.nextDirectJoin++}` }
      this.directJoinList.set(running.join, running)
    }
    running.flow = flow
    return running
  }

  /** `join.progress` of a Pair with IP join; one with no flow is a Send link's. */
  private directProgress(event: Record<string, unknown>): void {
    const running = this.directJoinOf(event)
    if (!running) return
    if (isDirectStep(event.step)) running.step = event.step
    if (typeof event.short_id === 'string') running.shortId = event.short_id
    this.port.changed()
    // Cancel was tapped before the helper named the flow.
    if (running.cancelling) void this.sendCancel(running).catch(() => undefined)
  }

  /** A flow nobody asked for (resumed at startup, or cancelled) ended: as its reply would. */
  private directFlowEnded(event: Record<string, unknown>): void {
    const running = this.directJoinOf(event)
    if (!running) return
    if (typeof event.error === 'string') {
      this.directEnded(running.join, new NetError('internal', undefined, {
        details: {
          helper: event.error,
          ...(typeof event.attempts_left === 'number' ? { attemptsLeft: event.attempts_left } : {})
        }
      }))
      return
    }
    this.directPaired(running.join, event)
  }

  private directEnded(join: string, error: unknown): void {
    const running = this.directJoinList.get(join)
    // Ended already (`helperGone` said the connection was lost): the first outcome stands.
    if (!running || running.done || running.error) return
    running.error = helperCode(error) ?? (error instanceof NetError ? error.code : 'internal')
    const left = helperAttempts(error)
    if (left !== undefined) running.attemptsLeft = left
    delete running.step
    delete running.cancelling
    this.port.changed()
  }

  /** The helper paired a Pair with IP join (its reply, or `join.direct.ended`): its row, then the ack. */
  private directPaired(join: string, answer: Record<string, unknown>): void {
    const running = this.directJoinList.get(join)
    try {
      const row = this.directRow(answer)
      if (running && row) {
        running.done = { node: row.localId, name: row.name }
        delete running.step
        delete running.cancelling
      }
    } catch (error) {
      if (running) this.directEnded(join, error)
      return
    }
    this.port.changed()
  }

  /**
   * A Pair with IP completion (`join.direct`'s reply, `join.direct.ended`, or `join.status` at a start): the host's
   * row, one way, as a QR code's Connect with "Also let" off makes it; then `join.ack` so it is told only once. A row
   * this completion wrote already is only acknowledged.
   */
  private directRow(paired: Record<string, unknown>): EnginePeerRow | undefined {
    const identity = typeof paired.identity === 'string' ? paired.identity : undefined
    const invitation = typeof paired.invitation === 'string' ? paired.invitation : undefined
    if (!identity || !invitation) return undefined
    const { peers } = this.port
    // A row serving it, or one added over SSH, which converts here keeping its addresses (as a Send link's does).
    const known = this.linkRow(undefined, identity)
    const row =
      known && known.receipt === invitation && known.state !== 'consented' && !known.source
        ? known
        : // Any older pairing with it (one added over SSH too) is replaced, or gains this direction, by the outcome.
          this.joined(
            known?.state === 'consented' ? known : undefined,
            { host: identity, invitation },
            { identity, ...(typeof paired.name === 'string' ? { name: paired.name } : {}) },
            [],
            'stays'
          )
    this.ackDirect(invitation)
    return row
  }

  /**
   * `join.ack {invitation}` once per completion, whichever of the join's own answer and a start's `join.status` saw
   * it first; sent again only after one that failed.
   */
  private ackDirect(invitation: string): void {
    if (this.directAcks.has(invitation)) return
    const sent = this.helper()
      .request('join.ack', { invitation })
      .then(
        () => {
          this.directAcks.set(invitation, true)
        },
        () => {
          this.directAcks.delete(invitation)
        }
      )
    this.directAcks.set(invitation, sent)
  }

  /**
   * At a start: Pair with IP joins the helper finished while nothing here heard (a recovery) get their rows. Answers
   * the rows it wrote.
   */
  private async recoverDirect(): Promise<NodeId[]> {
    const status = await this.helper().request('join.status', {})
    this.alive()
    const written: NodeId[] = []
    for (const done of Array.isArray(status.direct) ? status.direct : [])
      if (done && typeof done === 'object')
        try {
          const row = this.directRow(done as Record<string, unknown>)
          if (row) written.push(row.localId)
        } catch {
          // Its row is written at the next start: the helper keeps the completion until it is acknowledged.
        }
    this.port.changed()
    return written
  }

  // ---------------------------------------------------------------- host: the other direction

  /** `enrolled`: the host writes `awaiting_pairback` for the computer it just let in (§5.1 step 3). */
  private enrolled(event: Record<string, unknown>): void {
    const identity = typeof event.identity === 'string' ? event.identity : undefined
    const grant =
      typeof event.grant === 'number' || typeof event.grant === 'string'
        ? String(event.grant)
        : undefined
    if (!identity || grant === undefined) return
    const invitation = typeof event.invitation === 'string' ? event.invitation : undefined
    this.at('enrolled')
    if (event.provisional === true) {
      this.enrolledProvisional(identity, grant, invitation, typeof event.name === 'string' ? event.name : undefined)
      return
    }
    const name =
      (invitation && this.approvedNames.get(invitation)) ||
      (typeof event.name === 'string' && event.name) ||
      shortName(identity)
    if (invitation) this.approvedNames.delete(invitation)
    // Used: a link works once, so it leaves Active invites.
    if (invitation && this.openLinks.delete(invitation)) {
      this.linkEnded(invitation, 'used')
      this.port.changed()
    }
    const shown = invitation ? this.linkInvites.get(invitation) : undefined
    const { peers } = this.port
    this.letIn(identity, grant, name, invitation)
    if (shown) {
      const node = peers.byEndpoint(identity)?.localId
      if (node) shown.node = node
      // Used: the right code's try comes back, and no next code is shown.
      shown.attemptsLeft = this.triesBefore.get(shown.invitation) ?? shown.attemptsLeft
      shown.code = ''
      this.port.changed()
    }
  }

  /**
   * A Pair with IP enrollment (pair-with-IP design §1.4 step 8): its grant is provisional until the device's first
   * stream. The Allow kept for that request (by invitation and the enrolled device) takes the grant, on disk; the
   * other Allows on the invitation go (the helper dismissed their requests). No row is written or changed until the
   * grant commits; the dialog says "Letting <name> in…" meanwhile. Fails closed: with no Allow kept for it, or one
   * that cannot take the grant, the enrollment is undone (`grant.remove`) rather than let in at a level nobody saved.
   */
  private enrolledProvisional(identity: string, grant: string, invitation: string | undefined, said?: string): void {
    const { peers } = this.port
    const choice = invitation ? peers.directChoiceFor(invitation, identity) : undefined
    let kept = false
    if (choice)
      try {
        peers.setDirectChoiceGrant(choice.request, grant)
        kept = true
      } catch {
        // Undone below.
      }
    if (invitation) this.dropChoices(invitation)
    const direct = invitation ? this.directInvites.get(invitation) : undefined
    if (invitation) this.directCodes.delete(invitation)
    if (!kept) {
      this.failClosed(grant, undefined, direct)
      return
    }
    if (direct) direct.enrolled = { name: choice!.name || said || shortName(identity) }
    this.port.changed()
  }

  /**
   * `grant.committed`: a Pair with IP grant is the device's now. The level its Allow kept is saved first, on the row
   * it will take (or the row it has), then the row is written or updated, so its role follows that level from the
   * start. Fails closed: when the level cannot be saved the grant is removed and no row is written. A grant with no
   * kept Allow (an enrollment from before this computer kept them) is let in at View and chat, the narrowest level.
   * An Allow kept for another device than the one the grant is for (`identity`, when the helper names it) is not
   * this grant's, whatever its number.
   */
  private committed(grant: string, identity?: string): void {
    if (this.closing.has(grant)) return
    const { peers } = this.port
    const choice = peers.directChoiceByGrant(grant, identity)
    if (!choice) {
      void this.committedUnknown(grant).catch(() => undefined)
      return
    }
    const direct = this.directInvites.get(choice.invitation)
    const known = this.keptRow(choice.identity, choice.invitation)
    try {
      if (choice.access && this.port.applyAccess)
        this.port.applyAccess(known?.localId ?? peers.pendingAccess(choice.invitation), choice.access)
    } catch {
      this.failClosed(grant, choice.request, direct)
      return
    }
    this.letIn(choice.identity, grant, choice.name, choice.invitation)
    try {
      peers.dropDirectChoice(choice.request)
    } catch {
      // Matched by its grant only: a kept Allow of a grant that committed is never applied again.
    }
    const node = peers.byEndpoint(choice.identity)?.localId
    if (direct && node) direct.enrolled = { name: choice.name, node }
    this.port.changed()
  }

  /** A Pair with IP grant committed with no Allow kept for it: let in at View and chat, or removed when that fails. */
  private async committedUnknown(grant: string): Promise<void> {
    const listed = await this.helper().request('grants.list')
    this.alive()
    // Let in already (its kept Allow applied by a reconciliation that saw the grant first), or being removed.
    if (this.closing.has(grant) || this.port.peers.holdsGrant(grant)) return
    const found = (Array.isArray(listed.grants) ? listed.grants : []).find(
      (item: { grant?: unknown } | null) => item && String(item.grant) === grant
    ) as { identity?: unknown; receipt?: unknown; name?: unknown } | undefined
    if (!found || typeof found.identity !== 'string') return
    const receipt = typeof found.receipt === 'string' ? found.receipt : `grant-${grant}`
    const known = this.keptRow(found.identity, receipt)
    try {
      this.port.applyAccess?.(known?.localId ?? this.port.peers.pendingAccess(receipt), { ...accessPreset('view').fields })
    } catch {
      this.failClosed(grant)
      return
    }
    this.letIn(
      found.identity,
      grant,
      typeof found.name === 'string' && found.name ? found.name : shortName(found.identity),
      receipt
    )
    this.port.changed()
  }

  /**
   * The level picked could not be saved: the grant goes, so nothing is served at a level nobody picked. Until the
   * helper confirms, no row is written for it. Its kept Allow goes only then: a removal that fails leaves it, so the
   * next start's reconciliation applies it to the grant (or fails closed again).
   */
  private failClosed(grant: string, request?: string, direct?: NetEngineDirectInvite): void {
    this.closing.add(grant)
    void this.helper()
      .request('grant.remove', { grant: Number(grant) })
      .then(() => {
        this.closing.delete(grant)
        if (request)
          try {
            this.port.peers.dropDirectChoice(request)
          } catch {
            // Matched by its grant only, which is gone.
          }
      })
      .catch(() => undefined)
    if (direct) {
      delete direct.enrolled
      direct.ended = 'store_failed'
    }
    this.port.changed()
  }

  /** `enrollment.undone`: the device cancelled before its first stream. Nothing was written; its kept Allow goes. */
  private undone(grant: string, invitation: string): void {
    const choice = this.port.peers.directChoiceByGrant(grant)
    if (choice)
      try {
        this.port.peers.dropDirectChoice(choice.request)
      } catch {
        // Matched by its grant only, which is gone.
      }
    const shown = this.directInvites.get(invitation)
    if (shown) {
      delete shown.enrolled
      shown.ended = 'cancelled'
    }
    this.port.changed()
  }
  /** A grant this computer issued is let in: the row it owes, or a row added over SSH that converts. */
  private letIn(identity: string, grant: string, name: string, invitation: string | undefined): void {
    const { peers } = this.port
    // A computer added over SSH that joined this one's Send link: its row converts now, at enrollment only (§3.6).
    const added = peers
      .all()
      .find((row) => row.endpoint === identity && row.source === 'ssh' && isServingState(row.state))
    if (added && !peers.holdsGrant(grant)) {
      // It uses this computer now, through a new row (`replace`): the SSH row gives way, its grant going by id. This
      // computer added it over SSH (the new row keeps that route), so it uses that one too: both ways. Added the other
      // way round, only this one; a pairback, if it sends one, adds the other direction. It takes the level picked
      // with the link, else the one it had.
      const reserved = peers.reserved(invitation)
      // The SSH row is fenced in the same write as the new row: a failed write leaves it as it was.
      const row = peers.replaceWith(
        added.localId,
        {
          endpoint: identity,
          fingerprint: added.fingerprint,
          grant,
          name: added.name,
          state: 'connected',
          ...(added.ssh?.routeId ? {} : { ways: 'in' as const }),
          ...(added.ssh ? { ssh: added.ssh } : {}),
          ...(added.addresses?.length ? { addresses: added.addresses } : {}),
          ...(invitation ? { receipt: invitation, invitation } : {}),
          pairedAt: Date.now()
        },
        reserved ? { reservedFor: invitation } : {}
      )
      this.retired(added, grant)
      this.port.unblock?.(row.localId)
      this.pickedNow(invitation, identity, row.localId)
      this.helper().claim(identity)
      this.helper().reattach(identity, true)
      this.port.granted?.(row.localId)
      this.port.changed()
    } else this.owe(identity, grant, name, invitation)
  }

  /**
   * A row for a grant no row has (idempotent); its connections attach now. The other computer uses this one from
   * here on (`connected`, one way in); a pairback, if it sends one, adds the other direction.
   */
  private owe(
    identity: string,
    grant: string,
    name: string,
    receipt?: string,
    projection?: { role: string; account: boolean; phone: boolean; computerBinding?: string }
  ): void {
    const { peers } = this.port
    const account = projection?.account === true
    const binding = projection?.computerBinding
    let existing = peers.byEndpoint(identity)
    // Never convert an explicit pairing or a phone into an automatic computer, even on a racing grant list. The other
    // way round it is a new pairing: made by hand now, it takes the place of the one the account made.
    const byHand = !account && !!existing?.computerBinding
    if (existing && existing.computerBinding !== binding && !byHand) return
    if (peers.holdsGrant(grant, identity, account)) {
      const current = peers.byEndpoint(identity)
      if (account && current?.grant === grant && !current.source && !current.accountGrant) {
        peers.update(current.localId, { source: 'account', ...(projection?.phone && !current.deviceKind ? { deviceKind: 'phone' as const } : {}) })
        this.port.changed()
      }
      return
    }
    if (binding) this.keepAllowed(identity, binding)
    const reservedFor = binding ? (peers.reserved(computerReservation(binding)) ? computerReservation(binding) : computerReservation(identity)) :
      receipt ?? (account ? accountReservation(identity) : projection ? `grant:${identity}:${grant}` : undefined)
    // A computer the Mousse ID links may do nothing here until this owner lets it: turned on, it works on threads. One
    // that had an access here keeps it.
    const access = binding
      ? { ...accessPreset('work').fields, blocked: true }
      : projection && { ...accessPreset(presetOfRole(projection.role)).fields }
    let older: EnginePeerRow | undefined
    // An older pairing with that device (another receipt, already let in): this ceremony replaces it (`replace`). The
    // grant the helper gave this ceremony stays, whatever the old row held. A phone on the Plus account is no
    // ceremony: its row is let in on the account's grant as before, never replaced.
    if (existing && !account && existing.source !== 'ssh' && !this.keptRow(identity, receipt)) {
      older = existing
      existing = undefined
    }
    // This computer joined that one (its row runs its own ceremony), this ceremony's own row, or an account phone's.
    if (existing) {
      const letIn = existing.state === 'awaiting_pairback' || existing.state === 'connected'
      // The level the owner picked for this invitation, before the grant serves it (again on a repeat).
      const reserved = peers.reserved(reservedFor)
      if (letIn && reserved && this.port.levelSaved?.(reserved)) {
        this.port.copyAccess?.(reserved, existing.localId, !account)
        this.pickedNow(receipt, identity, existing.localId)
      } else if (letIn && access && !binding && !this.port.levelSaved?.(existing.localId)) {
        if (!this.port.applyAccess) return
        this.port.applyAccess(existing.localId, access)
      }
      peers.updateReleasing(
        existing.localId,
        letIn
          ? {
              grant,
              // A phone paired by hand, whose own grant the account's took the place of, stays that: it is let in again
              // by hand once the account lets it in no more (`accountLeft`).
              ...(account && !existing.source
                ? existing.grant || existing.regrant
                  ? { accountGrant: ACCOUNT_PHONE, regrant: null }
                  : { source: 'account' as const }
                : {}),
              ...(projection?.phone && !existing.deviceKind ? { deviceKind: 'phone' as const } : {}),
              // A computer this one only used now uses this one too.
              ...(existing.ways === 'out' ? { ways: null } : {})
            }
          : {},
        reserved ? reservedFor : undefined
      )
      if (letIn) {
        if (!account) this.port.unblock?.(existing.localId)
        if (existing.grant && existing.grant !== grant) this.port.teardown(existing.localId)
        this.helper().claim(identity)
        this.port.granted?.(existing.localId)
        this.port.changed()
      }
      return
    }
    // A recovered grant can carry only a role. A reservation without a saved policy still needs its preset, unless the
    // access this device had is kept (`add`) and allows no more than that role.
    const held = reservedFor ? peers.reserved(reservedFor) : undefined
    const before = account && !binding ? undefined : this.accessBefore(identity)
    // Linked by the Mousse ID with nobody asked here, one paired by hand before may do nothing until this owner lets it
    // again: then it has what it had.
    const off = !!binding && this.pairedByHandBefore(identity)
    const keeps = !!before && !off && (projection?.role !== 'view' || !before.work || !!binding)
    if (access && reservedFor && !keeps && (off || !(held && this.port.levelSaved?.(held)))) {
      if (!this.port.applyAccess) return
      try {
        this.port.applyAccess(held ?? peers.pendingAccess(reservedFor), off && before ? { ...before, blocked: true } : access)
      } catch {
        return
      }
    }
    if (!older) this.forgetOwed(identity)
    if (!older) this.accessBack(identity, reservedFor ? peers.reserved(reservedFor) : undefined, !!binding, account)
    // The row takes the id reserved with the owner's level in the same write: a stop before it leaves the
    // reservation for the next start's reconciliation. A replaced pairing is fenced in that write too, and the new row
    // keeps the routes the owner gave it (addresses, an SSH route) and, when none was picked now, its access.
    const row = peers.replaceWith(
      older?.localId,
      {
        endpoint: identity,
        fingerprint: fingerprintOf(identity),
        grant,
        name,
        state: 'connected',
        ...(binding ? { computerBinding: binding } : { ways: 'in' as const }),
        ...(account ? { source: 'account' as const } : {}),
        ...(older?.addresses?.length ? { addresses: older.addresses } : {}),
        ...(older?.ssh ? { ssh: older.ssh } : {}),
        ...(receipt ? { receipt, invitation: receipt } : {}),
        pairedAt: Date.now()
      },
      reservedFor ? { reservedFor } : {}
    )
    if (projection?.phone && !row.deviceKind) peers.update(row.localId, { deviceKind: 'phone' })
    if (!account) this.port.unblock?.(row.localId)
    this.helper().claim(identity)
    if (older) {
      this.retired(older, grant)
      // The replaced pairing's connections belong to this row now.
      this.helper().reattach(identity, true)
    }
    this.port.granted?.(row.localId)
    this.clearOld(row.localId)
    this.pickedNow(receipt, identity, row.localId)
    this.port.changed()
  }

  /**
   * What its owner saved for a computer under an Allow holds when the account links it by itself: a block, and a level
   * below the default. Nothing else reads it for a computer linked this way.
   */
  private keepAllowed(identity: string, binding: string): void {
    const { peers } = this.port
    const allowed = peers.reserved(accountReservation(identity))
    if (!allowed) return
    this.narrowOwn(allowed, peers.reserved(computerReservation(binding)) ?? peers.pendingAccess(computerReservation(identity)))
    peers.dropAccountReservation(accountReservation(identity))
  }

  /** The access kept in `own` for a computer the account links by itself gets no more than `allowed`, an Allow's, gives. */
  private narrowOwn(allowed: NodeId, own: NodeId): void {
    this.port.mergeAccess?.([own, allowed], own)
    this.port.peers.capLevel(own)
  }

  /**
   * A device removed here that has not heard so is let in again: the helper's record of it, kept to reach it, goes. Its
   * pairback, if it sends one, makes a new one.
   */
  forgetOwed(identity: string): void {
    if (!this.port.peers.toldNext(identity)) return
    void this.helper().request('peer.forget', { identity }).catch(() => undefined)
  }

  /**
   * The device's last pairing was ended by the other side, and the row about to be written takes up what was kept of it:
   * the access picked for it now (saved under `reserved`) goes there, else what it had stays. Let in by its owner it is
   * not blocked. Linked by the Mousse ID, which nobody here chose, a computer paired by hand before starts with no
   * access, and one the Mousse ID linked before has what it had.
   */
  private accessBack(identity: string, reserved: NodeId | undefined, automatic: boolean, account: boolean): void {
    const back = this.port.peers.endedRow(identity)
    if (!back) return
    const node = back.localId
    if (automatic)
      this.port.mergeAccess?.(reserved && !back.computerBinding ? [node, reserved] : [node], node, reserved ? [node, reserved] : [node])
    else {
      if (reserved && this.port.levelSaved?.(reserved)) {
        const before = this.port.peers.lostAccess(node) ?? this.port.peers.savedAccess(node)
        if (before) this.port.peers.update(node, { hadAccess: before })
        this.port.copyAccess?.(reserved, node, !account)
      }
      if (!account) this.port.unblock?.(node)
    }
  }

  /**
   * Its owner picked this access in the device's own Allow, which showed what it had: that is no news. Last, after what
   * older pairings with it left was taken up.
   */
  private pickedNow(receipt: string | undefined, identity: string, node: NodeId): void {
    if (receipt && this.pickedFor.delete(`${receipt} ${identity}`) && this.port.peers.get(node)?.hadAccess)
      this.port.peers.update(node, { hadAccess: null })
  }

  /** The access saved here for the device `identity`, which a new pairing with it keeps. */
  private accessBefore(identity: string): AccessPresetFields | undefined {
    const node = this.port.peers.earlierAccess(identity)
    return node && this.port.peers.savedAccess(node)
  }

  /** Whether what is kept here of the device `identity` is a pairing its owner made, not one of the Mousse ID. */
  private pairedByHandBefore(identity: string): boolean {
    const { peers } = this.port
    const earlier = peers.earlierAccess(identity)
    return [peers.endedRow(identity), earlier && peers.get(earlier)].some((row) => !!row && row.source !== 'account')
  }

  /** The role of a grant made now: for `access` when the owner picked it, else for what `node` may do here already. */
  private roleOf(node: NodeId | undefined, access?: AccessPresetFields): string {
    return grantRole(access ?? (node && this.port.accessNow?.(node)))
  }

  /**
   * Rows the host owes (§5.1 recovery: the app stopped between `enrolled` and its write): every live grant with no
   * row gets one. The helper keeps account grant IDs across restarts. Only a fresh explicit Allow takes a new ID.
   *
   * A list that was on its way while a device was paired or removed is older than that: it is read again. Or the pairing
   * just made would take up the grant of the one before, which the helper no longer has, and nothing that device sends
   * would be taken in.
   */
  private projection = Promise.resolve()

  reconcileGrants(helper = this.helper(), accountsOnly = false, signedOut = false, retrying = false): Promise<void> {
    if (!retrying && (accountsOnly || signedOut)) this.clearAccountRetry()
    const next = this.projection
      .then(() => this.projectGrants(helper, accountsOnly, signedOut, retrying))
      .then(() => this.port.grantsReconciled?.())
    this.projection = next.catch(() => undefined)
    void next.then(() => this.forgetUnused(helper)).catch(() => undefined)
    return next
  }

  /** The helper whose recovery here finished: every row it owes is written. */
  private recovered?: EngineHelper

  /**
   * The helper never links a computer of the Mousse ID by itself while it holds a record of one: that is a pairing made
   * by hand to it. A record no pairing here uses (versions up to 23 December 2026 left one when a computer let in by an
   * Allow signed out) keeps the two apart for good, so it goes. Nobody's Remove leaves one: that forgets the record
   * first, and until it has, or while the account's grant is refused here, the row says so. Only once every row is
   * written, and never while a pairing is being made, which may have its record before its row.
   */
  private async forgetUnused(helper: EngineHelper): Promise<void> {
    const { peers } = this.port
    const current = (): boolean => this.recovered === helper && this.port.helper() === helper && !this.stopped && !this.crashed
    const on = (): boolean => current() && helper.has('account-computers')
    const over = (row: EnginePeerRow): boolean => row.state === 'removed' || (row.state === 'ended' && row.ended?.why === 'signed_out_there')
    const unused = (identity: string): boolean =>
      on() && !this.pairingNow() &&
      !peers.all().some((row) => row.endpoint === identity &&
        (!over(row) || row.telling !== undefined || row.forgetting))
    if (!on()) return
    const listed = await helper.request('peers.list')
    const records = (Array.isArray(listed.peers) ? listed.peers : []).map((peer: { identity?: unknown } | null) => peer?.identity)
    const left = records.filter((identity): identity is string => typeof identity === 'string' && unused(identity))
    if (!left.length || (await helper.request('account.status')).state !== 'active') return
    const { members } = await helper.request('account.devices')
    const { grants } = await helper.request('grants.list')
    // A Pair with IP join the helper finished whose row is still to be written.
    const { direct: joined } = await helper.request('join.status', {})
    if (![members, grants, joined].every(Array.isArray)) return
    const named = (list: unknown, identity: string, also: (item: Record<string, unknown>) => boolean = () => true): boolean =>
      (list as Array<Record<string, unknown> | null>).some((item) => item?.identity === identity && also(item))
    for (const identity of left) {
      if (!named(members, identity, (member) => member.kind === 'computer' && member.blocked !== true)) continue
      if (named(grants, identity) || named(joined, identity)) continue
      const forget = async (): Promise<void> => {
        if (unused(identity)) await helper.request('peer.forget', { identity })
      }
      await (this.port.exclusive ? this.port.exclusive(identity, forget) : forget())
    }
  }

  /** Whether any pairing is being made here, by hand or over SSH: it may not name its computer yet. */
  private pairingNow(): boolean {
    const { peers } = this.port
    return this.joiningHosts.length > 0 || this.linkJoins.size > 0 || peers.journaledJoins().length > 0 ||
      peers.inState('ssh_requested').length > 0 || peers.inState('consented').length > 0 ||
      [...this.directJoinList.values()].some((running) => !running.done && !running.error)
  }

  private async projectGrants(
    helper: EngineHelper,
    accountsOnly: boolean,
    signedOut: boolean,
    retrying: boolean
  ): Promise<void> {
    if (this.port.helper() !== helper) return
    const ofAccount = (row: EnginePeerRow): boolean => row.source === 'account' || row.accountGrant !== undefined
    const hasAccountRows = this.port.peers.all().some(ofAccount)
    const accountStatus = hasAccountRows && !signedOut
      ? await helper.request('account.status').catch(() => undefined)
      : undefined
    const held = this.heldGrants()
    const answer = await helper.request('grants.list')
    this.alive()
    if (this.port.helper() !== helper) return
    if (!Array.isArray(answer.grants)) return
    const grants = answer.grants.filter((grant) => grant && typeof grant.identity === 'string' &&
      (typeof grant.grant === 'number' || typeof grant.grant === 'string'))
    const accountIdentities = new Set(grants.filter((grant) => grant.source === 'account').map((grant) => grant.identity))
    const directory = accountIdentities.size || accountStatus?.state === 'active'
      ? await helper.request('account.devices').catch(() => undefined)
      : undefined
    this.alive()
    if (this.port.helper() !== helper) return
    const statusAfter =
      hasAccountRows && !signedOut && accountStatus?.state === 'active' && directory
        ? await helper.request('account.status').catch(() => undefined)
        : undefined
    this.alive()
    if (this.port.helper() !== helper) return
    if (this.heldGrants() !== held) return this.projectGrants(helper, accountsOnly, signedOut, retrying)
    const members = Array.isArray(directory?.members) ? directory.members.filter((member) => member && member.blocked !== true) : undefined
    // account.devices returns only { members } without state: require the same active snapshot before and after.
    const consistentActive = sameActiveStatus(accountStatus, statusAfter)
    const present = consistentActive && members ? new Set(members.map((member) => member.identity)) : undefined
    const phones = new Set(members?.filter((member) => member.kind === 'client').map((member) => member.identity))
    const labels = new Map(members?.map((member) => [member.identity, typeof member.label === 'string' ? cleanName(member.label) : '']))
    const now = Date.now() / 1000
    // Only the helper can attest a computer binding. The optional device directory is for display.
    const enabled = helper.has('account-computers')
    const automatic = new Map<string, string>()
    for (const grant of grants) {
      if (enabled && grant.source === 'account' && typeof grant.computer_binding === 'string' &&
          /^[a-f0-9]{64}$/.test(grant.computer_binding) && !phones.has(grant.identity) &&
          !(typeof grant.expires_at === 'number' && grant.expires_at <= now))
        automatic.set(grant.identity, grant.computer_binding)
    }
    const latestStatus = statusAfter ?? accountStatus
    const unlinked = signedOut || latestStatus?.state === 'signed_out'
    const removals: Array<Promise<unknown>> = []
    for (const row of this.port.peers.all()) {
      // One its owner is removing (`leaveAccount`) goes with that.
      if (!isServingState(row.state) || !row.grant || row.leaving) continue
      // A phone that signed in again waits for Allow on the account, and is on its list meanwhile: paired by hand, it
      // needs none.
      const removedAccount = ofAccount(row) && (unlinked ||
        (!accountIdentities.has(row.endpoint) && present && (!present.has(row.endpoint) || row.accountGrant === ACCOUNT_PHONE)))
      // Keep the row and its policy when the helper has not confirmed removal yet.
      // A changed binding (account, Plus endpoint id, or agreement key) replaces the row; it is the same device still,
      // by its own key, so the access its owner chose is kept for it.
      const nextBinding = row.computerBinding ? automatic.get(row.endpoint) : undefined
      const rebound = Boolean(row.computerBinding && nextBinding && nextBinding !== row.computerBinding)
      if (removedAccount && row.source !== 'account') this.accountLeft(row)
      // Still signed in here, and the account lists that computer no more: it signed out there.
      else if (removedAccount && !unlinked && row.computerBinding) this.endedByOther(row.localId, 'signed_out_there')
      else if (removedAccount || rebound) {
        // Its bots stay as they were picked: they are the device's, not this row's, and it may be back at once.
        removals.push(this.dropAccountRow(row, true).catch(() => undefined))
      }
    }
    const stillHasAccountRows = this.port.peers.all().some((row) => isServingState(row.state) && ofAccount(row))
    if (!signedOut && !accountsOnly && stillHasAccountRows && latestStatus?.state === 'off') {
      this.scheduleAccountRetry(helper, retrying)
    } else if (retrying || latestStatus?.state !== 'off' || !stillHasAccountRows) {
      this.clearAccountRetry()
    }
    // Rows written under the system text Plus lists read as what the device is, until it says its name.
    for (const row of this.port.peers.all()) {
      const name = shownName(row.name, row.deviceKind === 'phone')
      if (isServingState(row.state) && name !== row.name) this.port.peers.update(row.localId, { name })
    }
    // Nothing is waited for from here to the last grant: the list stays as new as the rows it is laid on.
    for (const grant of grants) {
      const computerBinding = automatic.get(grant.identity)
      if (grant.computer_binding !== undefined && (!computerBinding || grant.computer_binding !== computerBinding)) continue
      if ((accountsOnly && grant.source !== 'account') || (unlinked && grant.source === 'account')) continue
      if (grant.source === 'account' && this.port.peers.all().some((row) => row.leaving && row.endpoint === grant.identity)) continue
      // A grant an SSH add made belongs to its request, never to an owed row; a removed request's goes.
      const request = typeof grant.receipt === 'string' ? this.port.sshRequest?.(grant.receipt) : undefined
      if (request === 'removed')
        removals.push(helper.request('grant.remove', { grant: grant.grant }).catch(() => undefined))
      if (request) continue
      // Nor is one whose request this computer no longer keeps while its SSH row still waits: the row settles it.
      if (
        typeof grant.receipt === 'string' &&
        this.port.peers
          .all()
          .some((row) => row.source === 'ssh' && row.ssh?.requestId === grant.receipt)
      )
        continue
      // A Pair with IP grant being removed gets no row. One with a kept Allow is let in at the level picked, as its
      // commit does (this list holds committed grants only): seen here first, or its commit missed by a restart.
      const id = String(grant.grant)
      if (this.closing.has(id)) continue
      let kept: boolean
      try {
        kept = !!this.port.peers.directChoiceByGrant(id, grant.identity)
      } catch {
        // Unreadable now: no row at a level nobody picked; the next reconciliation reads it again.
        continue
      }
      if (kept) {
        this.committed(id, grant.identity)
        continue
      }
      if (typeof grant.expires_at === 'number' && grant.expires_at <= now) continue
      if (computerBinding && this.adopted(grant.identity, id, computerBinding, grants)) continue
      this.owe(
        grant.identity,
        String(grant.grant),
        labels.get(grant.identity) ||
          (typeof grant.name === 'string' && grant.name ? shownName(grant.name, phones.has(grant.identity)) : shortName(grant.identity)),
        typeof grant.receipt === 'string' ? grant.receipt : undefined,
        {
          account: grant.source === 'account',
          phone: phones.has(grant.identity),
          ...(computerBinding ? { computerBinding } : {}),
          role: typeof grant.role === 'string' ? grant.role : 'view'
        }
      )
    }
    await Promise.all(removals)
    // One whose owner let it in by hand, before the computers of a Mousse ID were linked by themselves, is used too.
    for (const member of members ?? []) {
      const row = member.kind === 'computer' ? this.port.peers.byEndpoint(String(member.identity)) : undefined
      if (row && letInByAccount(row) && row.grant !== '') await this.use(row)
    }
    this.callAccountAgain()
  }

  /**
   * This computer uses one it only let in until now, with nobody asked: what it may do there is the other one's to say.
   * It doesn't wait to hear that it is let in (`startUsing`, access.ts): with both sides like this, neither ever calls.
   */
  private async use(row: EnginePeerRow): Promise<void> {
    if (row.ways !== 'in' || row.state !== 'connected') return
    try {
      // The helper calls it only through a record of its own.
      await this.helper().request('peer.add', { identity: row.endpoint, name: row.name, routes: [] })
      this.alive()
      if (this.port.peers.advance(row.localId, ['connected'], { ways: null, ...USED_AGAIN })) this.port.changed()
    } catch {
      // Tried again at the next account list or start.
    }
  }

  /** The helper stops calling a computer that refused this one: one the Mousse ID links is called again. */
  private callAccountAgain(): void {
    for (const row of this.port.peers.all())
      if (row.source === 'account' && !row.deviceKind && row.notAccepted && isServingState(row.state)) void this.dial(row).catch(() => undefined)
  }

  /**
   * The account lets this device in no more: its row goes. A computer this one also calls ends as at a Remove, which is
   * tried again until the helper forgot it: a record left behind would go on calling a computer the account linked, and
   * keep the account from linking the two again. `keepAccess` as for `EnginePeerStore.prune`: not when this owner
   * answered Block, or an owner of the account refused the device.
   */
  async dropAccountRow(row: EnginePeerRow, keepAccess = false): Promise<void> {
    const { peers } = this.port
    const node = row.localId
    this.port.teardown(node)
    // A computer an Allow let in may be back by itself: with less than the default, when its owner gave it less. Its
    // block is kept apart, as the next Allow ends it.
    if (keepAccess && !row.deviceKind && row.source === 'account' && !row.computerBinding && peers.hasAccess(node) && !this.port.accessNow?.(node).blocked)
      this.narrowOwn(node, peers.pendingAccess(computerReservation(row.endpoint)))
    if (letInByAccount(row)) {
      peers.update(node, { accountOnly: keepAccess || null })
      peers.markRemoving([node])
      this.port.changed()
      return this.endAgain(node)
    }
    peers.prune(node, keepAccess)
    this.port.changed()
  }

  /** Which device holds which grant here now: two answers are the same only when no pairing was made or ended between. */
  private heldGrants(): string {
    return this.port.peers
      .all()
      .filter((row) => isServingState(row.state) && row.grant)
      .map((row) => `${row.localId} ${row.grant}`)
      .sort()
      .join()
  }

  /**
   * The account's grant took the place of the one a hand-made pairing was let in under (the helper keeps one per
   * device): that pairing goes on under it, with the access its owner gave it. Only a pairing that held a grant of its
   * own which the helper lists no more: a device this owner never let in, or stopped, is let in by nothing here. True
   * when a hand-made pairing holds the account's grant now.
   */
  private adopted(identity: string, grant: string, binding: string, listed: Array<Record<string, unknown>>): boolean {
    const { peers } = this.port
    const row = peers.byEndpoint(identity)
    if (!row || row.computerBinding || row.deviceKind || row.source === 'account' || (!row.grant && !row.regrant)) return false
    if (row.grant === grant && row.accountGrant === binding) return true
    if (row.state !== 'connected' && row.state !== 'awaiting_pairback' && row.state !== 'ssh_granted') return false
    if (row.grant !== grant && listed.some((item) => String(item.grant) === row.grant)) return false
    // A block kept for the account's own row of that computer is a block of this one.
    const reservation = [computerReservation(identity), computerReservation(binding)].find((of) => peers.reserved(of))
    const reserved = reservation && peers.reserved(reservation)
    if (reserved) this.port.mergeAccess?.([row.localId], row.localId, [reserved])
    if (row.grant !== grant) this.port.endServing?.(row.localId)
    peers.updateReleasing(row.localId, { grant, accountGrant: binding, regrant: null }, reservation)
    this.helper().claim(identity)
    this.port.granted?.(row.localId)
    this.port.changed()
    return true
  }

  /**
   * The account no longer lets in the device of a hand-made pairing, whose own grant went when the account's took its
   * place: only what the account added goes. The pairing's own grant is made again (`finishRegrant`).
   */
  accountLeft(row: EnginePeerRow): void {
    const { peers } = this.port
    const node = row.localId
    // Nobody here let it in but the account: only this computer's own use of it stays, if it has any. A step of the
    // pairing that runs now ends first, so the grant it makes goes too.
    if (row.accountOnly) {
      const ended = row.ways !== 'in' ? Promise.resolve(this.running.get(node)).then(() => this.stopLettingIn(node))
        : row.accountGrant === ACCOUNT_PHONE ? this.dropAccountRow(row, true)
          : this.remove(node, undefined, true)
      return void ended.catch(() => undefined)
    }
    if (!peers.advance(node, SERVING, { grant: '', accountGrant: null, inUnused: null, regrant: true })) return
    this.port.endServing?.(node)
    this.port.changed()
    void this.endAgain(node)
  }

  /**
   * `pairback` from the joiner (§5.1 step 5): the caller holds the grant this computer made (the session checked
   * it); its addresses in private ranges are recorded (the helper refuses others), this computer dials back, and
   * its own hello answering marks the pairing `connected`.
   */
  async pairback(caller: EngineCaller, request: { routes: string[] }): Promise<void> {
    const { peers } = this.port
    const row = peers.serving(caller.node)
    if (!row) throw new NetError('forbidden')
    if (row.computerBinding) throw new NetError('bad_request', 'Mousse ID manages both directions.')
    if (row.deviceKind) throw new NetError('bad_request', 'A phone can only use this computer.')
    // A row only let in has no client of its own: the pairback is the other computer letting this one in too.
    if (row.state === 'connected' && row.ways !== 'in' && this.port.sessions.online(row.localId)) return
    this.at('pairback')
    // LAN routes are dialled at once; the others wait on the row until the owner taps Use (§1.3).
    const split = splitPairback(request.routes)
    if (!split)
      throw new NetError('bad_request', 'Those addresses cannot be dialled.', {
        details: { reason: 'bad_route' }
      })
    const add = (routes: string[]) =>
      this.helper().request('peer.add', { identity: row.endpoint, name: row.name, routes })
    try {
      try {
        await add(split.automatic)
      } catch (error) {
        // A 1.0 helper refuses the whole list for one address outside a private range (loopback, say): the
        // private ones are kept.
        const usable = split.automatic.filter(privateRoute)
        if (helperCode(error) !== 'bad_route' || usable.length === split.automatic.length)
          throw error
        await add(usable)
      }
    } catch (error) {
      if (helperCode(error) === 'bad_route')
        throw new NetError('bad_request', 'Those addresses are not on a private network.', {
          details: { reason: 'bad_route' }
        })
      throw error
    }
    await this.offer(row, split.offered)
    // Both ways from here: the helper holds its peer record now, so this computer may dial it.
    if (row.ways === 'in') {
      peers.advance(row.localId, ['connected'], { ways: null, ...USED_AGAIN })
      this.port.changed()
    }
    await this.waitOnline(row.localId, engineLimits().pairbackDeadlineMs, () => this.dial(row))
    this.alive()
    peers.advance(row.localId, ['awaiting_pairback'], { state: 'connected' })
    this.port.changed()
  }

  /**
   * The routes a pairback offered outside the automatic rule, kept on the row as "Addresses <B> offered" (those it
   * dials already are left out).
   */
  private async offer(row: EnginePeerRow, offered: string[]): Promise<void> {
    const { peers } = this.port
    const known = row.addresses ?? []
    const fresh = offered.filter((route) => !known.includes(route))
    // A tailnet address is inside the owner's own tailnet: it is used at once, as a LAN one is, so a computer that
    // paired over Tailscale is reached back over Tailscale without a Use. Internet addresses and tunnels still wait.
    let now = row.waysOff?.tailnet ? [] : fresh.filter(tailnetRoute)
    let waiting = fresh.filter((route) => !now.includes(route))
    if (now.length) {
      const addresses = [...now, ...known]
      try {
        await this.helper().request('peer.addresses.set', { identity: row.endpoint, routes: ownerRoutes(row, addresses) })
        peers.setAddresses(row.localId, addresses)
      } catch {
        // A helper that refuses them: they wait for Use like the others, and the pairback goes on.
        waiting = fresh
        now = []
      }
    }
    if (!waiting.length && !row.offered?.length) {
      if (now.length) this.port.changed()
      return
    }
    peers.update(row.localId, { offered: waiting })
    this.port.changed()
  }

  /**
   * The other device said its name in `hello` (§5.1), as a caller or answering one: a row under a name nobody gave it
   * takes it (`Computer 04a1b2c3` from a Send link, "Windows PC" from the account). A real name the row has stays, and
   * a device that says only what it is ("Phone") names nothing.
   */
  named(node: NodeId, said: string): void {
    const row = this.port.peers.serving(node)
    const name = cleanName(said)
    if (!row || !name || name === row.name) return
    if (row.name !== shortName(row.endpoint) && (!isStandIn(row.name) || isStandIn(name))) return
    this.port.peers.update(node, { name })
    this.port.changed()
  }

  /** The session features the other computer's app said in its last `hello` here (as a caller). */
  heard(node: NodeId, features: readonly string[], deviceKind?: 'phone'): void {
    const row = this.port.peers.serving(node)
    if (deviceKind === 'phone' && row && !row.computerBinding && !row.deviceKind)
      this.port.peers.update(node, { deviceKind: 'phone' })
    this.clearOld(node)
    this.callerFeatures.set(node, [...features])
    this.port.changed()
  }

  // ---------------------------------------------------------------- connections and recovery

  /**
   * The device is paired: what an earlier pairing with it left, made with a key that was lost since, goes. The access
   * its owner chose stays, unless some was picked now; a block, only on a pairing the account made by itself, which
   * nobody here allowed again.
   */
  private clearOld(node: NodeId): void {
    const { peers } = this.port
    const row = peers.serving(node)
    if (!row || !isPairedState(row.state)) return
    this.forgetOldRoutes(row)
    const old = peers.rowsOfDevice(row).filter((other) => other.state === 'key_replaced' || other.state === 'ended')
    if (!old.length) return
    for (const { localId } of old.sort((a, b) => b.pairedAt - a.pairedAt)) {
      this.port.keepAccess?.(localId, node, !row.computerBinding)
      peers.prune(localId)
    }
    this.port.changed()
  }

  /** The SSH routes kept to tell the device of an earlier removal go once it is paired again. */
  private forgetOldRoutes(row: EnginePeerRow): void {
    const { peers } = this.port
    const rows = peers.all()
    for (const old of rows) {
      const route = old.ssh?.routeId
      if (old.state !== 'removed' || old.endpoint !== row.endpoint || !route || old.telling !== undefined) continue
      if (!rows.some((other) => other.state !== 'removed' && other.ssh?.routeId === route))
        void this.port.helper()?.request('ssh.forget', { route_id: route }).catch(() => undefined)
      peers.update(old.localId, { ssh: null })
    }
  }

  /** A client of a pairing is ready: waiters wake, and a pairing that owes its pairback sends it now. */
  clientReady(node: NodeId): void {
    this.admitted(node)
    this.clearOld(node)
    this.outsideWindow.delete(node)
    this.parked.delete(node)
    for (const wake of [...this.waiters]) wake()
    const row = this.port.peers.serving(node)
    if (
      row &&
      !skipsCeremony(row) &&
      (row.state === 'granted' ||
        row.state === 'joined' ||
        (row.source === 'ssh' && row.state === 'ssh_granted'))
    )
      void this.advance(node)
  }

  /**
   * After each helper `hello` (a start, or a helper started again): removals finish, each unfinished ceremony
   * resumes, the host's owed rows are written, and every pairing with an address is dialled again.
   */
  async recover(): Promise<void> {
    const { peers } = this.port
    const helper = this.port.helper()
    // A Remove that asked the Mousse ID was cut short: it goes on before that device can use anything.
    for (const { localId } of peers.all().filter((row) => row.leaving && isServingState(row.state))) await this.remove(localId).catch(() => undefined)
    for (const row of peers.inState('removing')) await this.endAgain(row.localId)
    // A ceremony's replace a stop cut short: the old pairing's grant goes by id and its row is pruned.
    for (const row of peers.inState('replaced')) await this.endAgain(row.localId)
    // A join sent beside an older pairing and not answered (a stop, a lost answer): asked again with its ticket.
    for (const pending of peers.journaledJoins())
      if (!this.joinsWaiting.journals.has(pending.invitation))
        await this.resumeJournal(pending).catch(() => undefined)
    // A direction the owner removed stays removed: its grant goes before any owed row could take it back.
    for (const row of peers.all()) if (row.revoking || row.forgetting || row.regrant) await this.endAgain(row.localId)
    await this.mergeRows().catch(() => undefined)
    const reconciled = await this.reconcileGrants().then(
      () => true,
      () => false
    )
    for (const row of peers.inState('connected')) this.clearOld(row.localId)
    for (const row of peers.inState('connected')) if (row.stoppedUsing) await this.use(row)
    this.tellOwed()
    // Invitations end with the helper run that made them: once every owed row is written, no reserved id is waiting
    // for one. While a row may still be owed, its reserved id and level stay for the next try.
    if (reconciled)
      try {
        peers.clearPendingAccess()
      } catch {
        // Cleared at the next start.
      }
    // A pairing that starts while the helper is asked runs its own steps: only the rows there now, and those the
    // helper finished meanwhile, are resumed here.
    const resumed = new Set(peers.all().map((row) => row.localId))
    let written = reconciled
    const direct = await this.recoverDirect().catch((): NodeId[] => {
      written = false
      return []
    })
    for (const node of direct) resumed.add(node)
    if (written && helper) {
      this.recovered = helper
      void this.forgetUnused(helper).catch(() => undefined)
    }
    for (const row of peers.all()) {
      if (this.crashed || this.stopped) return
      if (!resumed.has(row.localId)) continue
      if (
        row.state === 'consented' ||
        row.state === 'joined' ||
        row.state === 'granted' ||
        row.link?.pending
      )
        void this.advance(row.localId)
      if (
        (row.state === 'joined' ||
          row.state === 'granted' ||
          row.state === 'connected' ||
          row.state === 'ssh_granted') &&
        row.ways !== 'in' &&
        !this.parked.has(row.localId)
      )
        void this.dial(row).catch(() => undefined)
    }
  }

  /**
   * Rows stored for one device become one: its hand-made pairing before the account's own, holding the grant the
   * helper serves, with every direction, address and SSH route the rows had. What the device may do here is the
   * narrowest its rows allowed, and a block on any of them stays.
   */
  private async mergeRows(): Promise<void> {
    const { peers } = this.port
    const groups = new Map<string, EnginePeerRow[]>()
    for (const row of peers.all())
      if (row.state === 'connected' || row.state === 'ssh_granted')
        groups.set(row.endpoint, [...(groups.get(row.endpoint) ?? []), row])
    if (![...groups.values()].some((rows) => rows.length > 1)) return
    const listed = await this.helper().request('grants.list')
    this.alive()
    const grants = (Array.isArray(listed.grants) ? listed.grants : []) as Array<Record<string, unknown> | null>
    for (const [endpoint, found] of groups) {
      const rows = found.map((row) => peers.get(row.localId) ?? row).filter((row) => isServingState(row.state))
      if (rows.length < 2) continue
      const live = grants.find((grant) => grant?.identity === endpoint)
      const serves = (row: EnginePeerRow): boolean => !!live && row.grant === String(live.grant)
      const worth = (row: EnginePeerRow): number =>
        (row.computerBinding ? 0 : 8) + (row.source === 'account' ? 0 : 4) + (serves(row) ? 2 : 0) + (row.state === 'connected' ? 1 : 0)
      const [keep, ...others] = [...rows].sort((a, b) => worth(b) - worth(a) || a.pairedAt - b.pairedAt) as [
        EnginePeerRow,
        ...EnginePeerRow[]
      ]
      const holder = rows.find(serves)
      const letIn = rows.filter((row) => row.grant !== '' && directionOf(row) !== 'out')
      const using = rows.filter((row) => directionOf(row) !== 'in')
      const ways: EngineWays | null = !letIn.length ? 'out' : !using.length ? 'in' : null
      const binding = keep.source !== 'account' && holder && live?.source === 'account' ? (holder.computerBinding ?? holder.accountGrant ?? ACCOUNT_PHONE) : undefined
      const routes = rows.map((row) => row.ssh).filter((ssh) => ssh?.routeId && !ssh.removed)
      const list = (key: 'addresses' | 'approved' | 'offered'): string[] => [
        ...new Set([keep, ...others].flatMap((row) => row[key] ?? []))
      ]
      const addresses = list('addresses')
      const told = [keep, ...others].find((row) => row.reach)?.reach
      const typed = [...new Set([keep, ...others].flatMap((row) => row.typed ?? []))]
      const waysOff: EngineWaysOff = Object.assign({}, ...rows.map((row) => row.waysOff ?? {}))
      this.port.mergeAccess?.(
        (letIn.length ? letIn : [keep]).map((row) => row.localId),
        keep.localId,
        rows.map((row) => row.localId)
      )
      for (const row of others) this.port.teardown(row.localId)
      // One added over SSH keeps being that only while it still has just the direction that made.
      const plain = keep.source === 'ssh' && directionOf(keep) !== (ways ?? undefined)
      peers.absorb(
        others.map((row) => row.localId),
        keep.localId,
        {
          grant: (holder ?? letIn[0])?.grant ?? '',
          ...(keep.deviceKind ? {} : { ways: keep.source === 'ssh' && !plain ? null : ways }),
          ...(plain ? { source: null } : {}),
          ...(keep.source !== 'ssh' || plain || rows.some((row) => row.source !== 'ssh') ? { state: 'connected' as const } : {}),
          ...(binding ? { accountGrant: binding } : {}),
          ...(routes.length && !keep.ssh?.routeId ? { ssh: routes[0]! } : {}),
          approved: list('approved').filter((route) => !addresses.includes(route)),
          offered: list('offered').filter((route) => !addresses.includes(route)),
          ...(told ? { reach: told } : {}),
          typed,
          waysOff,
          ...(using.length ? USED_AGAIN : {}),
          notAccepted: using.length && using.every((row) => row.notAccepted) ? true : null,
          inUnused: holder?.inUnused ? true : null
        },
        addresses
      )
      this.helper().claim(endpoint)
      this.helper().reattach(endpoint, true)
      this.port.granted?.(keep.localId)
    }
    this.port.changed()
  }

  /** A pairing step failed: it is tried again after `ms`, at most `pairingRetryMs`, while this run lasts. */
  private retryLater(node: NodeId, ms = Infinity): void {
    if (this.retries.has(node) || this.stopped || this.crashed) return
    const timer = setTimeout(() => {
      this.retries.delete(node)
      // A parked SSH login waits for the owner's Retry: a step that would dial it again does not run.
      if (!this.stopped && !this.crashed && !this.parked.has(node)) void this.advance(node)
    }, Math.min(ms, engineLimits().pairingRetryMs))
    timer.unref?.()
    this.retries.set(node, timer)
  }

  /** The helper's events this module answers. */
  event(event: Record<string, unknown>): void {
    try {
      switch (event.ev) {
        case 'approval': {
          // A phone on the Plus account is the account module's (`account.ts`).
          if (event.kind === 'account') return
          if (typeof event.request !== 'string' && typeof event.request !== 'number') return
          const request = String(event.request)
          // A Pair with IP request is sent again whenever its device comes or goes or it is allowed: same id.
          const direct = event.kind === 'direct'
          this.approvals.set(request, {
            request,
            invitation: String(event.invitation ?? ''),
            name: typeof event.name === 'string' ? event.name : '',
            device: typeof event.device === 'string' ? event.device : '',
            ...(typeof event.identity === 'string' ? { identity: event.identity } : {}),
            ...(direct
              ? {
                  kind: 'direct' as const,
                  state: event.state === 'away' ? ('away' as const) : ('connected' as const),
                  decision: event.decision === 'allowed' ? ('allowed' as const) : ('pending' as const),
                  ...(typeof event.answer_by === 'number' ? { answerBy: event.answer_by } : {})
                }
              : {})
          })
          this.port.changed()
          return
        }
        case 'approval.ended': {
          if (event.kind === 'account') return
          // A Pair with IP request is over: enrolled, cancelled by its device, declined, dismissed for another
          // device, or its Allow window ended. What the owner picked for it goes with it.
          const request = String(event.request)
          const gone = this.approvals.delete(request)
          // Enrolled: its Allow is kept for the enrollment that follows. Otherwise the Allow goes with it.
          if (event.reason !== 'enrolled')
            try {
              if (!this.port.peers.directChoice(request)?.grant) this.port.peers.dropDirectChoice(request)
            } catch {
              // Never matched again: its request ended.
            }
          if (gone) this.port.changed()
          return
        }
        case 'enrolled':
          this.enrolled(event)
          return
        case 'grant.committed':
          this.committed(String(event.grant), typeof event.identity === 'string' ? event.identity : undefined)
          return
        case 'enrollment.undone':
          this.undone(String(event.grant), String(event.invitation))
          return
        case 'join.progress':
          this.directProgress(event)
          return
        case 'join.direct.ended':
          this.directFlowEnded(event)
          return
        case 'invite.ended': {
          this.answering.delete(String(event.invitation))
          for (const [request, approval] of this.approvals)
            if (approval.invitation === event.invitation) this.approvals.delete(request)
          // Used: its enrollment may still be on its way and takes the Allow's pick with it.
          if (event.reason !== 'used')
            this.dropChoices(String(event.invitation))
          if (this.openLinks.has(String(event.invitation)))
            this.linkEnded(String(event.invitation), String(event.reason ?? 'ended'))
          this.openLinks.delete(String(event.invitation))
          const shown = this.linkInvites.get(String(event.invitation))
          if (shown) shown.ended = String(event.reason ?? 'ended')
          const direct = this.directInvites.get(String(event.invitation))
          if (direct) {
            direct.ended = String(event.reason ?? 'ended')
            // Nothing more is read out from an invitation that ended.
            this.directCodes.delete(direct.invitation)
          }
          this.port.changed()
          return
        }
        case 'invite.code': {
          const direct = this.directInvites.get(String(event.invitation))
          if (direct) {
            if (typeof event.code === 'string' && this.directCodes.get(direct.invitation)) this.directCodes.set(direct.invitation, event.code)
            if (typeof event.attempts_left === 'number') direct.attemptsLeft = event.attempts_left
            this.port.changed()
            return
          }
          const shown = this.linkInvites.get(String(event.invitation))
          if (!shown) return
          if (typeof event.code === 'string') shown.code = event.code
          if (typeof event.attempts_left === 'number') {
            this.triesBefore.set(shown.invitation, shown.attemptsLeft)
            shown.attemptsLeft = event.attempts_left
          }
          this.port.changed()
          return
        }
        case 'join.code_needed':
        case 'join.attempt_failed': {
          const running = this.linkJoins.get(String(event.invitation))
          if (!running) return
          running.needsCode = true
          if (typeof event.attempts_left === 'number') running.attemptsLeft = event.attempts_left
          running.wrong = event.ev === 'join.attempt_failed'
          this.port.changed()
          return
        }
        case 'grant.closed': {
          // A grant this computer issued is gone (its removal saved): whatever the pairing runs here ends.
          const grant = String(event.grant)
          for (const row of this.port.peers.all())
            if (row.grant === grant) this.port.teardown(row.localId)
          return
        }
        case 'dial.failed':
        case 'conn.down': {
          // A failed dial names its code in `why` (`reason` is its text); a closed connection in `reason`.
          const reason = String((event.ev === 'dial.failed' ? event.why : event.reason) ?? '')
          const row =
            typeof event.identity === 'string'
              ? this.port.peers.byEndpoint(event.identity)
              : undefined
          if (!row) {
            const owed = typeof event.identity === 'string' ? this.port.peers.toldNext(event.identity) : undefined
            if (owed && event.ev === 'dial.failed' && reason === 'not_authorized') void this.forgetTold(owed.localId).catch(() => undefined)
            return
          }
          // An SSH login only the owner can fix: the helper stops (`retry_ms` null), and so does this computer.
          if (event.ev === 'dial.failed' && event.retry_ms === null && isSshParked(reason)) {
            this.park(row.localId, reason)
            return
          }
          if (
            reason === 'peer_certificate' &&
            /validity|window/i.test(String(event.reason ?? ''))
          ) {
            this.outsideWindow.add(row.localId)
            this.port.changed()
          }
          // A closed connection says nothing yet: a grant also goes when a new pairing takes its place, or the account's
          // does. The helper dials again by itself, and that dial is let in or refused.
          const asks = reason === AWAITING_ALLOW && row.source === 'account'
          if (event.ev === 'dial.failed' && (reason === 'not_authorized' || reason === 'grant_revoked' || asks)) void this.checkRefusal(row)
          return
        }
      }
    } catch {
      // A crash point a test set, or a write that failed: the next start or connection recovers it.
    }
  }

  // ---------------------------------------------------------------- removal

  /**
   * Remove (§5.4): the row is `removing` first (from then on nothing is served to it), the pairing's work ends,
   * the helper removes the grant (journaled) and forgets the peer, and one transaction prunes the rows it left and
   * makes the row a tombstone. Every pairing with that device goes the same way. Resolves once that committed, or once
   * the helper could not take it yet: the row stays `removing`, still refused, and is tried again by itself.
   */
  // ---------------------------------------------------------------- replace (rule 7)

  /**
   * `replace` (`docs/plans/computer-ids.md`, "Enrollments", rule 7): an older pairing with the same device gives way to a
   * new ceremony's row. It stops serving at once (`replaced`) and its work ends; then its grant goes by its grant id
   * (unless the new ceremony holds that same grant), and it is pruned by pairing id: its policy, streams, outbox and
   * the rest, as `prune` does. Nothing here matches by endpoint: the peer record, the SSH requests and any other grant
   * of that device stay, unlike a Remove. The fence is written with the new row (`replaceWith`, or a hello's pin);
   * this is what follows once that write committed.
   */
  private retired(old: EnginePeerRow, keepGrant?: string): void {
    const { peers } = this.port
    this.port.teardown(old.localId)
    this.callerFeatures.delete(old.localId)
    this.parked.delete(old.localId)
    this.unfinished.delete(old.localId)
    this.port.changed()
    // A failure leaves the row `replaced`: the joiner's grant step finishes it first, and every start tries again.
    void this.finishReplaced(peers.get(old.localId) ?? old, keepGrant).catch(() => this.retryEnd(old.localId))
  }

  /**
   * A journaled join asked again: its outcome is taken as the first answer's would have been (`joined`). One the helper
   * no longer takes (used up, refused, or that host gone) ends the journal and changes nothing: the older pairing
   * stays as it is.
   */
  private async resumeJournal(pending: { invitation: string; older: NodeId; journal: Record<string, unknown> }): Promise<void> {
    const { peers } = this.port
    const ticket = typeof pending.journal.ticket === 'string' ? pending.journal.ticket : undefined
    if (!ticket || !(peers.serving(pending.older) || peers.get(pending.older)?.ended)) return peers.dropJournal(pending.invitation)
    const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
    const approved = strings(pending.journal.approved)
    const share = strings(pending.journal.share)
    const back = pending.journal.back !== false
    const came =
      pending.journal.arrival === 'link'
        ? { arrival: 'link' as const, ...(typeof pending.journal.confirmed === 'string' ? { confirmed: pending.journal.confirmed } : {}) }
        : undefined
    const helper = this.helper()
    const { host } = readTicket(ticket)
    let answer: Record<string, unknown>
    this.joiningHosts.push(host)
    try {
      answer = await this.askJoin(joinFields(ticket, approved, came), () => true)
    } catch (error) {
      // Only a final answer ends the journal (refused, the ticket used up or no good, or that host removed here); a
      // helper that failed for now is asked again at the next start, as the host may have let this computer in already.
      const expiresAt = ticketExpiry(ticket)
      const expired = expiresAt !== undefined && expiresAt * 1000 <= Date.now()
      if (isRefusal(error) || isJoinEnded(error) || expired) peers.dropJournal(pending.invitation)
      return
    } finally {
      this.joiningHosts.splice(this.joiningHosts.indexOf(host), 1)
    }
    this.alive()
    this.joined(
      undefined,
      { host, invitation: pending.invitation },
      answer,
      share,
      back,
      approved,
      pending.older
    )
  }

  /**
   * A new pairing proved the computer an older one holds (that computer lost its network key and paired again): the
   * older row, fenced in the same write as the new pin, ends as `replace` ends one.
   */
  retiredOlder(row: EnginePeerRow): void {
    this.retired(row)
  }

  /** Steps 3 and 5 of `replace`; a stop before they end finishes at the next start (`recover`). */
  private async finishReplaced(row: EnginePeerRow, keepGrant?: string): Promise<void> {
    if (row.state !== 'replaced') return
    const { peers } = this.port
    // A grant the account made (a Mousse Plus phone) is no pairing's: `replace` never takes it, as Remove never does.
    const listed = await this.helper().request('grants.list')
    const account = new Set(
      (Array.isArray(listed.grants) ? listed.grants : [])
        .filter((grant: Record<string, unknown> | null) => grant?.source === 'account')
        .map((grant: Record<string, unknown>) => String(grant.grant))
    )
    for (const held of [row.grant, row.revoking ?? '']) {
      if (held === '' || held === keepGrant || account.has(held) || !Number.isSafeInteger(Number(held))) continue
      // A grant another row holds now (the helper handed the same one to the new ceremony) stays.
      if (peers.all().some((other) => other.localId !== row.localId && (other.grant === held || other.revoking === held)))
        continue
      try {
        // Only the grant: `grant.remove` takes the approvals kept for that device too, and those are the new pairing's.
        await this.helper().request('grant.revoke_local', { grant: Number(held) })
      } catch (error) {
        if (helperCode(error) !== 'not_found') throw error
      }
    }
    this.alive()
    peers.prune(row.localId)
    this.port.changed()
  }

  /**
   * This computer's owner removes `node`: on the same Mousse ID, it is taken off that first, by the server, so nothing
   * links the two again (`account.device.remove`). False when it is not on it. When the server does not take it off,
   * this throws and nothing changed. `remove` goes next: it ends what is left here, at the next start when this
   * computer stops before that (`leaving`).
   */
  async leaveAccount(node: NodeId): Promise<boolean> {
    const row = this.port.peers.serving(node)
    if (!row || !/^[0-9a-f]+$/i.test(row.endpoint)) return false
    const under = this.leavings.get(row.endpoint)
    if (under) return under
    const run = this.takeOffAccount(row).finally(() => this.leavings.delete(row.endpoint))
    this.leavings.set(row.endpoint, run)
    return run
  }

  private async takeOffAccount(row: EnginePeerRow): Promise<boolean> {
    const { peers } = this.port
    const rows = peers.rowsOfDevice(row).filter((other) => isServingState(other.state))
    const ofAccount = rows.some((other) => other.source === 'account' || other.accountGrant !== undefined)
    const mark = (leaving: 'asking' | 'left' | null): void => {
      for (const { localId } of rows) if (peers.serving(localId)) peers.update(localId, { leaving })
    }
    if (rows.some((other) => other.leaving)) return true
    const helper = this.port.helper()
    if (!helper) {
      if (ofAccount) throw accountLeaveError(undefined, row.name)
      return false
    }
    mark('asking')
    try {
      const { removed } = await helper.request('account.device.remove', { identity: row.endpoint }, ACCOUNT_LEAVE_MS)
      this.at('left-account')
      const left = removed === true || ofAccount
      mark(left ? 'left' : null)
      return left
    } catch (error) {
      if (this.stopped || this.crashed) throw error
      // The helper went away before it answered, and nobody knows what the server did: the Remove goes on, and asks it
      // again (`finishRemoval`).
      if (!helperCode(error)) return true
      mark(null)
      // The list was not read since the start. A pairing nothing says the Mousse ID links ends here all the same.
      if (helperCode(error) === 'no_list' && !ofAccount) return false
      throw accountLeaveError(helperCode(error), row.name)
    }
  }

  /**
   * `ask` is called right before the device is served nothing more: it refuses by throwing, and nothing has changed.
   * `leftAccount`: nobody removed it here, the Mousse ID account lets it in no more (`accountLeft`).
   */
  async remove(node: NodeId, ask?: () => void, leftAccount = false): Promise<void> {
    const { peers } = this.port
    const row = peers.get(node)
    if (!row) throw new NetError('bad_request', 'Unknown device.')
    if (row.state === 'removed') return
    // The other side ended it: only what was kept for the next pairing with that device is left.
    if (row.state === 'ended') {
      this.port.ownerRemoved?.(row)
      peers.prune(node)
      this.port.changed()
      return
    }
    // Made with this computer's old key: the new key's helper holds nothing of it (a grant or peer of the same
    // computer it holds now is a new pairing's), so only the rows made with the old key go here.
    if (row.state === 'key_replaced') {
      for (const old of peers.rowsOfDevice(row)) {
        if (old.state !== 'key_replaced') continue
        this.port.ownerRemoved?.(old)
        peers.prune(old.localId)
      }
      this.port.changed()
      return
    }
    const under = this.removals.get(node)
    if (under && !row.ended) {
      // Another Remove or a replacement of this row runs, or failed and waits for its next try.
      if (row.state === 'removing' && !leftAccount && row.accountOnly) peers.update(node, { accountOnly: null })
      if (row.state === 'removing' || row.state === 'replaced') return under
      // One direction or an old grant of it ends: the pairing itself is still there after that.
      await under.catch(() => undefined)
      return this.remove(node, ask, leftAccount)
    }
    if (row.state === 'removing' && row.ended) {
      peers.update(node, { ended: null })
      return this.endAgain(node)
    }
    // What the Mousse ID links is taken off that first (`leaveAccount`). A phone paired by hand as well is that no more
    // from here on, so it is gone once the account lets it in no more.
    if (!row.leaving) {
      if (row.accountGrant === ACCOUNT_PHONE) {
        peers.update(node, { source: 'account', accountGrant: null })
        this.port.changed()
        throw managedByAccount()
      }
      if (row.source === 'account') throw managedByAccount()
    }
    if (row.state === 'replaced') return this.endAgain(node)
    // Every pairing with that device goes: none of them may come back as a second row of it.
    const rows = peers.rowsOfDevice(row).filter((other) => other.localId === node || other.source !== 'account' || other.leaving)
    ask?.()
    for (const other of rows) if (other.state === 'ended') peers.prune(other.localId)
    const run = this.removing(rows.filter((other) => other.state !== 'replaced' && other.state !== 'ended')).finally(() => {
      for (const { localId } of rows) if (this.removals.get(localId) === run) this.removals.delete(localId)
    })
    if (!leftAccount) for (const other of rows) if (other.accountOnly) peers.update(other.localId, { accountOnly: null })
    for (const { localId } of rows) this.removals.set(localId, run)
    return run
  }

  /**
   * `node` uses this computer no more, and this one goes on using it: its grant here is revoked. A pairing with only
   * that direction is removed whole. An owner turns its access off instead; this is for one the account no longer lets in.
   */
  async stopLettingIn(node: NodeId): Promise<void> {
    const { peers } = this.port
    const row = peers.get(node)
    if (!row) throw new NetError('bad_request', 'Unknown device.')
    // It is let in no more already (that ended there a moment ago, say).
    if (directionOf(row) === 'out' && isServingState(row.state)) return
    if (row.state !== 'connected' || row.ways || row.grant === '' || row.source) return this.remove(node)
    const under = this.removals.get(node) ?? this.running.get(node)
    if (under) {
      await under.catch(() => undefined)
      return this.stopLettingIn(node)
    }
    const run = this.endIn(row).finally(() => this.removals.delete(node))
    this.removals.set(node, run)
    return run
  }

  /** It no longer uses this computer: serving stops first, then the helper drops the grant (`grant.revoke_local`). */
  private async endIn(row: EnginePeerRow): Promise<void> {
    const { peers } = this.port
    const node = row.localId
    const grant = row.grant
    // From here nothing is served to it: no row holds the grant, and the row keeps it as revoking until the helper
    // has dropped it, so a stop in between finishes the removal at the next start.
    const { accountGrant = null } = row
    const accountOnly = row.accountOnly ? true : null
    if (!peers.advance(node, ['connected'], { grant: '', ways: 'out', revoking: grant, inUnused: null, accountGrant: null, accountOnly: null })) return
    this.port.stopServing?.(node)
    this.port.changed()
    this.at('revoking')
    await this.port.told?.(node)
    this.port.endServing?.(node)
    try {
      await this.finishRevoke(peers.get(node)!)
    } catch (error) {
      if (helperCode(error) !== 'managed_by_account') return this.retryEnd(node)
      // Still let in, by the account: the row says so again.
      peers.advance(node, ['connected'], { grant, ways: null, revoking: null, accountGrant, accountOnly })
      this.port.changed()
      throw managedByAccount()
    }
  }

  /** The grant of a removed direction goes at the helper; the row keeps it as `revoking` until it has. */
  private async finishRevoke(row: EnginePeerRow): Promise<void> {
    const grant = row.revoking!
    try {
      await this.helper().request('grant.revoke_local', { grant: Number(grant) })
    } catch (error) {
      if (helperCode(error) !== 'not_found') throw error
    }
    this.alive()
    this.port.peers.update(row.localId, { revoking: null })
    this.port.changed()
  }

  /**
   * The grant `node` still has to lose, if any, goes. A new grant is made only after it: the helper keeps one for each
   * device, and answers with the old one while it is there. One that is the Mousse ID account's by now is the
   * account's to end.
   */
  async finishOldGrant(node: NodeId): Promise<void> {
    const row = this.port.peers.get(node)
    if (!row?.revoking) return
    await this.finishRevoke(row).catch((error) => {
      if (helperCode(error) !== 'managed_by_account') throw error
      this.port.peers.update(node, { revoking: null })
    })
  }

  /**
   * The other computer stopped letting this one in: this computer's use of it ends here too, and starts again by itself
   * when it lets this one in again.
   */
  endedThere(node: NodeId): void {
    const row = this.port.peers.serving(node)
    if (!row || row.state !== 'connected' || directionOf(row) || !row.grant || row.source) return
    if (this.removals.has(node) || !this.stopUsing(row)) return
    const run = this.closeOut(node).finally(() => this.removals.delete(node))
    this.removals.set(node, run)
    void run.catch(() => undefined)
  }

  /**
   * The other side ended the pairing (it said so, or the Mousse ID account lists it no more): what is left of it here
   * goes, as at a Remove, and the row stays as `ended`. Written down at once; the rest runs once `after` settles, so an
   * answer to what was heard still goes out.
   */
  endedByOther(node: NodeId, why: NetEngineEndedWhy, after: Promise<void> = Promise.resolve()): void {
    const { peers } = this.port
    const row = peers.serving(node)
    if (!row || this.removals.has(node)) return
    // Signing out ends what the account made. A removal ends every pairing with that device.
    const nodes = (why === 'signed_out_there' ? [row] : peers.rowsOfDevice(row).filter((other) => isServingState(other.state))).map((other) => other.localId)
    peers.markRemoving(nodes, { ended: { at: Date.now(), why } })
    for (const other of nodes) {
      this.parked.delete(other)
      this.unfinished.delete(other)
      this.port.stopServing?.(other)
    }
    this.port.changed()
    for (const wake of [...this.waiters]) wake()
    void after.then(async () => {
      if (this.stopped || this.crashed) return
      for (const other of nodes) await this.endAgain(other)
    })
  }

  /**
   * Before a new pairing with `endpoint`: every removal of an earlier one under way here is done, or failed and waits
   * for its next try, and nothing is being said to it about one: the new pairing doesn't wait for a device to hear of
   * the old one's end.
   */
  async settled(endpoint: string): Promise<void> {
    for (const row of this.port.peers.inState('removing')) if (row.endpoint === endpoint) await this.endAgain(row.localId)
    const telling = this.telling.get(endpoint)
    telling?.hurry.abort()
    await telling?.done
  }

  /** The row uses the device no more, from this write on; its peer record goes next (`closeOut`), a start included. */
  private stopUsing(row: EnginePeerRow): boolean {
    const { peers } = this.port
    const stopped = peers.advance(row.localId, ['connected'], {
      ways: 'in',
      forgetting: true,
      notAccepted: null,
      offered: null,
      reach: null,
      typed: null,
      approved: null,
      share: null,
      link: null
    })
    if (!stopped) return false
    peers.setAddresses(row.localId, [])
    this.outsideWindow.delete(row.localId)
    this.parked.delete(row.localId)
    this.port.changed()
    return true
  }

  private async closeOut(node: NodeId): Promise<void> {
    const row = this.port.peers.serving(node)
    if (!row) return
    this.at('forgetting')
    this.port.helper()?.dropCallBack(row.endpoint)
    this.port.sessions.closeClients(node, 'peer_forgotten')
    await this.finishForget(row).catch(() => this.retryEnd(node))
  }

  /** The helper's peer record of a device this computer stopped using goes; the row says so until it has. */
  private async finishForget(row: EnginePeerRow): Promise<void> {
    const { peers } = this.port
    // Another pairing with that device still uses it: the one record is that pairing's now.
    const used = peers
      .all()
      .some((other) => other.localId !== row.localId && other.endpoint === row.endpoint && isServingState(other.state) && directionOf(other) !== 'in')
    if (!used) await this.helper().request('peer.forget', { identity: row.endpoint })
    const routeId = row.state === 'removed' ? row.ssh?.routeId : undefined
    if (routeId) await this.helper().request('ssh.forget', { route_id: routeId }).catch(() => undefined)
    this.alive()
    peers.update(row.localId, { forgetting: null, ...(routeId ? { ssh: null } : {}) })
    this.port.changed()
  }

  /** An end the helper could not take yet (a Remove, a stopped direction) is tried again by itself while this run lasts. */
  private retryEnd(node: NodeId): void {
    if (this.endRetries.has(node) || this.stopped || this.crashed) return
    const timer = setTimeout(() => {
      this.endRetries.delete(node)
      // Without a helper, the next one's hello finishes it (`recover`).
      if (!this.stopped && !this.crashed && this.port.helper()) void this.endAgain(node)
    }, engineLimits().pairingRetryMs)
    timer.unref?.()
    this.endRetries.set(node, timer)
  }

  /** The rest of an end that was cut short, one at a time per pairing; it waits for its next try when it fails. */
  private async endAgain(node: NodeId): Promise<void> {
    const under = this.removals.get(node)
    if (under) return under.catch(() => undefined)
    const run = this.finishEnd(node)
      .catch((error) => {
        if (helperCode(error) !== 'managed_by_account' && !isManaged(error)) this.retryEnd(node)
      })
      .finally(() => {
        if (this.removals.get(node) === run) this.removals.delete(node)
      })
    this.removals.set(node, run)
    return run
  }

  private async finishEnd(node: NodeId): Promise<void> {
    const { peers } = this.port
    let row = peers.get(node)
    if (!row) return
    if (row.state === 'removing') {
      await this.finishRemovalLocked(row)
      // A new pairing took the row up while that ran: the grant of the old one is still to go.
      row = peers.serving(node)
      if (!row) return
    }
    if (row.state === 'replaced') return this.finishReplaced(row)
    await this.finishOldGrant(node)
    if (row.forgetting) await this.finishForget(row)
    if (row.regrant) await this.finishRegrant(node)
  }

  /**
   * A hand-made pairing outlives the account's grant that stood in for its own: the device is let in again under a
   * grant of the pairing's, at the access its owner set and over the ways it had. Never while the account still lets
   * it in: the helper keeps one grant per device.
   */
  private async finishRegrant(node: NodeId): Promise<void> {
    const { peers } = this.port
    const row = peers.serving(node)
    if (!row?.regrant) return
    const helper = this.helper()
    const listed = await helper.request('grants.list')
    const held = (Array.isArray(listed.grants) ? (listed.grants as Array<Record<string, unknown>>) : []).find(
      (grant) => grant?.identity === row.endpoint
    )
    if (held?.source === 'account') throw new NetError('peer_offline', "Networking hasn't applied it yet. Retrying.")
    const role = this.roleOf(node)
    // A grant has one way at least; one that is off is taken away again as it is listed.
    const ways = allowedWays(row.waysOff)
    const answer = held ?? (await helper.request('grant.add', {
      identity: row.endpoint,
      name: grantName(row.name, shortName(row.endpoint)),
      role,
      ways: ways.length ? ways : ['lan']
    }))
    this.alive()
    if (typeof answer.grant !== 'number' && typeof answer.grant !== 'string') throw new NetError('internal', 'The helper named no grant.')
    if (!peers.serving(node)?.regrant) return
    peers.update(node, { grant: String(answer.grant), regrant: null })
    helper.claim(row.endpoint)
    this.port.granted?.(node)
    this.port.changed()
  }

  // ---------------------------------------------------------------- telling a device it was removed

  /** Dials every removed device that has not heard so; its connection says it (`tellRemoved`). */
  private tellOwed(): void {
    clearTimeout(this.tellTimer)
    this.tellTimer = undefined
    if (this.stopped || this.crashed) return
    const owed = this.port.peers.owedTelling()
    if (!owed.length) return
    const helper = this.port.helper()
    if (!helper) return
    for (const row of this.addingOverSsh() ? [] : owed) {
      if (this.telling.has(row.endpoint)) continue
      void helper.dial(row.endpoint).catch((error) => {
        // It lets this computer in no more, or the helper knows it no more: there is nothing left to end or to reach.
        // One just taken off the Mousse ID may be between two grants (`checkRefusal`), so only the last refusal counts.
        const refusals = (this.refusedTelling.get(row.localId) ?? 0) + 1
        if (isRefusal(error) && refusals < TELL_REFUSALS) return void this.refusedTelling.set(row.localId, refusals)
        this.refusedTelling.delete(row.localId)
        if (isRefusal(error) || helperCode(error) === 'no_peer') return this.forgetTold(row.localId).catch(() => undefined)
        return undefined
      })
    }
    this.tellTimer = setTimeout(() => this.tellOwed(), engineLimits().tellRemovedMs)
    this.tellTimer.unref?.()
  }

  /** Whether `node` is a removed device that is still to hear of it, and is not paired again. */
  private owesTelling(node: NodeId): boolean {
    if (this.stopped || this.crashed || this.addingOverSsh()) return false
    return this.port.peers.owedTelling().some((row) => row.localId === node)
  }

  /**
   * A computer being added over SSH is known only once it answered, and may have made the new pairing before that: until
   * then no device is told of an earlier removal, or that one could end the new pairing.
   */
  private addingOverSsh(): boolean {
    return this.port.peers.inState('ssh_requested').length > 0
  }

  /**
   * This computer's connection to a removed device that is still to hear of it: it is told, then forgotten. Undefined
   * for any other connection. It rejects when the device did not hear, and the connection is tried again.
   */
  tellRemoved(connection: EngineConnection): Promise<void> | undefined {
    const node = connection.peer
    if (connection.direction !== 'outbound' || !this.owesTelling(node)) return undefined
    const endpoint = this.port.peers.get(node)!.endpoint
    const hurry = new AbortController()
    const run = this.port.sessions.sayRemoved(connection, () => this.owesTelling(node), hurry.signal).then(async (heard) => {
      if (!heard) throw new NetError('peer_offline')
      await this.forgetTold(node)
    })
    const telling = { done: run.catch(() => undefined), hurry }
    this.telling.set(endpoint, telling)
    void telling.done.then(() => {
      if (this.telling.get(endpoint) === telling) this.telling.delete(endpoint)
    })
    return run
  }

  /**
   * The removed device heard (or refuses this computer). Written down at once, so nothing dials it again; what was kept
   * to reach it goes after, at the next try or start when the helper can't now (`forgetting`).
   */
  private async forgetTold(node: NodeId): Promise<void> {
    if (!this.owesTelling(node)) return
    this.port.peers.update(node, { telling: null, forgetting: true })
    await this.removals.get(node)?.catch(() => undefined)
    await this.endAgain(node)
  }

  private async removing(rows: EnginePeerRow[]): Promise<void> {
    const { peers } = this.port
    // Only a device this computer uses can be reached to hear it later: one that only used this one finds itself refused.
    // One only the Mousse ID linked hears it from that.
    const owed = rows
      .filter((row) => directionOf(row) !== 'in' && row.source !== 'account' && isPairedState(row.state) && row.state !== 'awaiting_pairback')
      .map((row) => row.localId)
    peers.markRemoving(rows.map((row) => row.localId), { telling: owed })
    for (const { localId } of rows) {
      this.parked.delete(localId)
      this.port.stopServing?.(localId)
    }
    this.port.changed()
    // A step that waits for a connection stops now; one waiting on the helper (`grant.add`, say) ends first, so
    // the grant it made is there to revoke and it writes nothing after.
    for (const wake of [...this.waiters]) wake()
    this.at('removing')
    if (this.port.told)
      await Promise.all(
        rows.map(async (row) => {
          if (await this.port.told!(row.localId, true)) peers.update(row.localId, { telling: null })
        })
      )
    for (const { localId } of rows) this.port.teardown(localId)
    for (const { localId } of rows) await this.running.get(localId)?.catch(() => undefined)
    this.alive()
    // A prepare of that computer running now ends first (it sees the row `removing` and records nothing more); its
    // grant is then there to remove.
    for (const { localId } of rows)
      try {
        await this.finishRemovalLocked(peers.get(localId)!)
      } catch (error) {
        if (isManaged(error)) throw error
        this.alive()
        this.retryEnd(localId)
      }
  }

  /** Steps 2 and 3 under the lock the SSH prepares of that computer take (§3.6). */
  private finishRemovalLocked(row: EnginePeerRow): Promise<void> {
    const finish = () => this.finishRemoval(this.port.peers.get(row.localId) ?? row)
    return this.port.exclusive && row.endpoint
      ? this.port.exclusive(row.endpoint, finish)
      : finish()
  }

  /** Steps 2 and 3 of a removal; a replay that finds the grant or the peer gone already carries on. */
  private async finishRemoval(row: EnginePeerRow): Promise<void> {
    if (row.state !== 'removing') return
    const { peers } = this.port
    // The device was paired again meanwhile, under this row or beside it: what the new pairing holds is not touched.
    const over = (): boolean => peers.get(row.localId)?.state !== 'removing'
    const again = (): EnginePeerRow[] => peers.all().filter((other) => other.endpoint === row.endpoint && isServingState(other.state))
    this.port.teardown(row.localId)
    const helper = this.port.helper()
    if (!helper) throw new NetError('peer_offline', "Couldn't remove; try again.")
    // Removing its grant, or forgetting it, makes the helper drop a join with that device: one that is no part of this
    // removal runs on, and takes this row up or fails first.
    if ((row.ended || again().length) && this.joining(row)) throw new NetError('peer_offline', "Couldn't remove; try again.")
    if (row.invitation && row.state === 'removing' && row.ticket)
      await helper.request('join.cancel', { invitation: row.invitation }).catch(() => undefined)
    if (row.link?.pending)
      await helper
        .request('join.cancel', { invitation: row.link.invitation })
        .catch(() => undefined)
    this.unfinished.delete(row.localId)
    let onAccount = false
    try {
      // The row's grant, and any other this computer made for that endpoint (a `grant.add` whose answer the
      // removal overtook): none may outlive the removal and bring the pairing back. Not one a new pairing with that
      // device holds.
      const grants = new Set<number>()
      const listed = await helper.request('grants.list')
      if (over()) return
      // One the Mousse ID gave is not this computer's to remove.
      for (const held of [row.source === 'account' || row.accountGrant ? '' : row.grant, row.revoking ?? ''])
        if (held !== '' && Number.isSafeInteger(Number(held))) grants.add(Number(held))
      const newer = again().map((other) => other.grant)
      for (const grant of Array.isArray(listed.grants) ? listed.grants : []) {
        if (!grant || grant.identity !== row.endpoint || !Number.isSafeInteger(Number(grant.grant))) continue
        // The Mousse ID account's grant is the account's to end: that computer is linked again below.
        if (grant.source === 'account') {
          onAccount = true
          grants.delete(Number(grant.grant))
        } else if (newer.includes(String(grant.grant)) || this.enrolling(grant.receipt, row)) grants.delete(Number(grant.grant))
        else grants.add(Number(grant.grant))
      }
      // `grant.remove` takes the approvals kept for that device too, and those are a new pairing's when it uses it.
      for (const grant of grants)
        await helper.request(again().some((other) => directionOf(other) !== 'in') ? 'grant.revoke_local' : 'grant.remove', { grant })
    } catch (error) {
      // Its grant comes from the Mousse ID account: the helper never removes it here. The row is what it was, never
      // left `removing`.
      if (helperCode(error) === 'managed_by_account') {
        this.port.peers.advance(row.localId, ['removing'], { state: row.retired ? 'key_replaced' : 'connected' })
        this.port.changed()
        throw managedByAccount()
      }
      throw new NetError('peer_offline', "Couldn't remove; try again.", {
        details: { reason: helperCode(error) ?? 'helper' }
      })
    }
    this.at('grant-removed')
    if (over()) return
    if (row.leaving === 'asking') {
      try {
        await helper.request('account.device.remove', { identity: row.endpoint }, ACCOUNT_LEAVE_MS)
        onAccount = false
      } catch (error) {
        // Asked again until the server answers; one it refuses stays on the Mousse ID.
        if (!REFUSED_BY_ACCOUNT.has(helperCode(error) ?? '')) throw error
      }
      this.alive()
      if (over()) return
      peers.update(row.localId, { leaving: 'left' })
    }
    // A device still to be told it was removed stays known to the helper until it was (`tellOwed`).
    if (peers.get(row.localId)?.telling === undefined) {
      const used = again().some((other) => directionOf(other) !== 'in')
      // An SSH add B never answered knows B only by its request (`ssh:<id>`): the helper holds no peer for it.
      if (row.endpoint && !row.endpoint.startsWith('ssh:') && !used) await helper.request('peer.forget', { identity: row.endpoint })
      // A: the SSH route it kept for the other computer goes too (its config and pin).
      if (row.ssh?.routeId)
        await helper.request('ssh.forget', { route_id: row.ssh.routeId }).catch(() => undefined)
    }
    await this.port.removed?.(row)
    this.alive()
    if (over()) return
    // Read again: a Remove here since then keeps nothing of it.
    if (peers.get(row.localId)?.ended) peers.endRow(row.localId)
    else {
      // Still marked, it left the account and nobody here removed it: what its owner chose for it is kept. One the
      // account refused (`dropAccountRow`) was not removed here either: its bots stay as they were picked.
      const leftAccount = !!peers.get(row.localId)?.accountOnly
      if (!leftAccount && (row.source !== 'account' || row.leaving)) this.port.ownerRemoved?.(row)
      peers.prune(row.localId, leftAccount)
    }
    this.port.changed()
    this.tellOwed()
    // Only the pairing made by hand ended: the account links that computer from here on.
    if (onAccount && this.port.helper() === helper) void this.reconcileGrants(helper, true).catch(() => undefined)
  }

  /** Whether a grant with `receipt` is a new pairing's, let in here a moment ago, whose row is still to be written. */
  private enrolling(receipt: unknown, removed: EnginePeerRow): boolean {
    if (typeof receipt !== 'string' || receipt === removed.receipt || receipt === removed.invitation) return false
    return this.approvedNames.has(receipt) || this.linkInvites.has(receipt) || this.directInvites.has(receipt)
  }

  // ---------------------------------------------------------------- helpers

  private helper(): EngineHelper {
    const helper = this.port.helper()
    if (!helper) throw new NetError('peer_offline', 'Networking is starting.')
    return helper
  }

  private async dial(row: EnginePeerRow): Promise<void> {
    if (this.port.sessions.online(row.localId)) return
    await this.helper().dial(row.endpoint, row.localId)
  }

  /** Waits until a client of `node` is ready, at most `ms`, asking `connect` now and after each retry wait. */
  private async waitOnline(node: NodeId, ms: number, connect: () => Promise<void>): Promise<void> {
    const until = Date.now() + ms
    while (!this.port.sessions.online(node)) {
      this.alive()
      if (!this.port.peers.serving(node)) throw new NetError('cancelled', 'Removed.')
      const left = until - Date.now()
      if (left <= 0) throw new NetError('peer_offline')
      let wake = (): void => undefined
      const woken = new Promise<void>((resolve) => (wake = resolve))
      const check = (): void => {
        if (this.port.sessions.online(node) || this.stopped || !this.port.peers.serving(node)) wake()
      }
      this.waiters.add(check)
      // A connection the other side refused (it had no row yet) is asked for again after a while.
      const timer = setTimeout(wake, Math.min(left, engineLimits().pairingRetryMs))
      try {
        await connect().catch(() => undefined)
        check()
        await woken
      } finally {
        clearTimeout(timer)
        this.waiters.delete(check)
      }
    }
  }

  /** A crash point of a step run outside the ceremony (asking for the other direction); throws once stopped. */
  checkpoint(step: PairingStep): void {
    this.at(step)
  }

  /** A test's crash point: from here this run writes nothing more. */
  private at(step: PairingStep): void {
    this.alive()
    if (this.port.crashAt?.(step)) {
      this.crashed = true
      throw new NetError('cancelled', `Stopped at ${step} for a test.`)
    }
  }
  private alive(): void {
    if (this.crashed || this.stopped) throw new NetError('cancelled')
  }
}

const SERVING = [
  'consented',
  'joined',
  'granted',
  'awaiting_pairback',
  'connected',
  'ssh_requested',
  'ssh_granting',
  'ssh_granted'
] as const

/** A Send link join that ended, as the joiner's dialog says it; `already` is existing access (§3.6). */
function linkError(reason: string): NetError {
  return new NetError('bad_request', LINK_TEXT[reason] ?? LINK_NOT_USED, {
    details: { reason: reason === 'already' ? 'link_not_used' : reason }
  })
}

/**
 * The helper's join answer when this computer removed the host while the join ran (`peer.forget` won): it stored
 * nothing, or what it stored went with the removal.
 */
const isForgotten = (error: unknown): boolean => helperCode(error) === 'forgotten'
/** A join the helper will never finish (`LINK_ENDED`, but for a route that may come back). */
const isJoinEnded = (error: unknown): boolean => {
  const code = helperCode(error)
  return code !== undefined && code !== 'no_route' && LINK_ENDED.has(code)
}

/** Why a join ended without pairing, by the helper's code; without one, its link had ended. */
const unpairedWhy = (code: string | undefined): NetEngineUnpairedWhy =>
  code === 'declined' || code === 'pairing_declined' ? 'declined' : code === 'no_route' ? 'not_reached' : 'link_over'

const removedWhileJoining = (): NetError => new NetError('cancelled', 'Removed while joining.')

const DIRECT_STEPS: readonly NetEngineDirectStep[] = ['connecting', 'checking_code', 'awaiting_approval', 'reconnecting']
const isDirectStep = (value: unknown): value is NetEngineDirectStep =>
  (DIRECT_STEPS as readonly unknown[]).includes(value)

/** When a stored ticket's invitation ends, in seconds since 1970; undefined when it names none or can't be read. */
function ticketExpiry(ticket: string | undefined): number | undefined {
  try {
    return ticket ? readTicket(ticket).expiresAt : undefined
  } catch {
    return undefined
  }
}

/**
 * A row this computer had with the host before Connect: one it only used turns both ways when "Also let" is ticked;
 * one that lets the host in already stays so (Connect never takes access away). Joining it is this owner adding the
 * use of it again, which a removal of that use no longer holds back.
 */
function joinWays(
  row: EnginePeerRow,
  back: boolean
): Pick<EnginePeerChange, 'ways' | 'oneWay' | 'waysOff'> & typeof USED_AGAIN {
  // The ways it is joined over are on again, whatever was turned off before.
  if (back) return { oneWay: null, waysOff: null, ...USED_AGAIN, ...(row.ways === 'out' ? { ways: null } : {}) }
  return { oneWay: true, waysOff: null, ...USED_AGAIN, ...(!row.ways && row.grant === '' ? { ways: 'out' as const } : {}) }
}

/**
 * Whether the computer of `row` goes on using this one when this owner pairs with it just to use it: one the Mousse ID
 * lets in, and with `anyPairing` one let in by hand too. One added over SSH keeps its own rules.
 */
const staysLetIn = (row: EnginePeerRow, anyPairing = false): boolean =>
  row.source !== 'ssh' && !row.deviceKind && row.grant !== '' && directionOf(row) !== 'out' &&
  (anyPairing || row.source === 'account' || row.accountGrant !== undefined)

/**
 * The row of a device that may use this computer already, once this owner pairs with it by hand to use it too: a pairing
 * made by hand now. What only the account let in here stays the account's to end, unless this ceremony lets it in as well.
 */
function madeByHand(row: EnginePeerRow, back: boolean): EnginePeerChange {
  if (back) return { accountOnly: null }
  if (row.source !== 'account') return {}
  return { source: null, computerBinding: null, accountGrant: row.computerBinding ?? ACCOUNT_PHONE, accountOnly: true }
}

/**
 * The other computer refuses this one (it removed it, or never let it in). A route it refuses for this computer
 * (`route_not_allowed`) is not that: the next route may work. A refused join is named by its code; a refused dial is
 * `unreachable` to the helper like any other that failed, and only its `why` tells it apart.
 */
export function isRefusal(error: unknown): boolean {
  const code = refusalCode(error)
  return code === 'not_authorized' || code === 'grant_revoked' || code === 'pairing_declined'
}

/** The other computer is of the same Mousse ID and has not let this one in: its owner was asked there, by the call itself. */
export const isAwaitingAllow = (error: unknown): boolean => refusalCode(error) === AWAITING_ALLOW

const AWAITING_ALLOW = 'awaiting_approval'

function refusalCode(error: unknown): string | undefined {
  const named = helperCode(error)
  return named === 'unreachable' ? helperWhy(error) : named
}

/**
 * A join's fields (§1.3): the ticket, pinned, and the hints Connect approved.
 */
function joinFields(
  ticket: string,
  approved: readonly string[],
  came?: { arrival: 'link'; confirmed?: string }
): Record<string, unknown> {
  return {
    ticket,
    pinned: true,
    ...(came ?? {}),
    ...(approved.length ? { approved: [...approved] } : {})
  }
}

/**
 * A computer of the Mousse ID that this owner let in, or whose Mousse ID says it may come in, without the automatic link
 * that uses both ways: this computer calls it only through a record of its own.
 */
const letInByAccount = (row: EnginePeerRow): boolean => row.source === 'account' && !row.computerBinding && !row.deviceKind

const isManaged = (error: unknown): boolean =>
  (error as { details?: { reason?: unknown } } | undefined)?.details?.reason === 'managed_by_account'

/** After so many refusals in a row, a removed device is told no more. */
const TELL_REFUSALS = 5

/** The helper gives up on the server before this. */
const ACCOUNT_LEAVE_MS = 60_000

/** The server's answers to `account.device.remove` that asking again does not change. */
const REFUSED_BY_ACCOUNT = new Set(['forbidden', 'not_found', 'invalid', 'version', 'own_device', 'bad_request', 'unknown_op'])

/** Remove refused for a device of the Mousse ID account (`managed_by_account`). */
export function managedByAccount(): NetError {
  return new NetError('forbidden', MANAGED_BY_ACCOUNT_TEXT, { details: { reason: 'managed_by_account' } })
}

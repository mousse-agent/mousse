import {
  GROUP_DEVICE_ABILITIES,
  GROUP_SEND_PASSING,
  GROUP_WATCH,
  type GroupCachedInput,
  type GroupCachedReply,
  type GroupCalls,
  type GroupDeviceAbility,
  type GroupSummary,
  type GroupCapability,
  type GroupMethod,
  type GroupReceipt,
  type GroupSendReceipt,
  type GroupWatchEvent,
  type GroupWatchInput,
  type GroupWatchReply,
  type GroupLimits,
  type GroupUncapped,
  groupMentionsFit,
  SEND_EXTRA_MENTIONS
} from '../../shared/groups'
import { DomainRpcError } from '../protocol/domainRegistry'
import { validComputerProposal, validPermissionInput, validPhoneProposal } from './validation'
import { admissionOps, livePersonal, phoneOps, type ComputerPeer, type PersonalOp, type PersonalProfile, type PhonePeer } from './runtime/livePersonal'
import type { ComputerFlight } from './runtime/computerPersonal'
import { draftOps, nativeDraft, type DraftOp } from './runtime/nativeDraft'
import { createRoleHandlers } from './runtime/roles'
import type { GroupAudience, GroupPermissionCalls, GroupPermissionEvent } from '../../shared/groupPermissions'
import { DelegationWakes } from './runtime/wakes'
import { sameReader, type OwnerSession } from './runtime/ownerSession'
import { calendarSettings, type CalendarIdentity, type CalendarSettingsScope } from './runtime/calendarSettings'
import { revisionFromValue } from '../integrations/revision'
import { personalMethods, type PersonalManagementPort } from './runtime/personalManagement'
import { PhoneReviews } from './runtime/phoneReviews'
import { PrivateSessions, approvalOps, privateCapabilities, publicationCapabilities, requestOps, verifiedPrivateOffer, type Dispatch, type PrivateOp, type PublicationOp } from './runtime/session'
import { command, groupClientInstalled, groupClientSupportsUncapped, groupServerLocalOnly, groupProfileProvisioned, provisionEmptyProfile, Replies, spawnGroupClient, type GroupChild } from './pipe'
import type { GroupChangeRequest } from '../../shared/groupChanges'
import type { GroupChangeResult, GroupMessagePage, GroupMessagesEvent } from '../../shared/groupMessages'
import type { GroupMessageCache } from './messageCache'
import type { MessageChanges } from './messageChanges'
import type { UnsentMessages } from './unsentMessages'
import type { StagedFiles } from './files/stagedFiles'
import type { GroupPictures } from './pictures/groupPictures'
import { SilentGroups } from './silentGroups'
import { GROUP_FILE_OPS, type GroupFileCalls, type GroupFileOp } from '../../shared/groupFiles'
import type { GroupPictureOp } from '../../shared/groupPictures'
import { chatMethods, methods, type AckedChannel, readChannelAudience, validAudienceInput, validCachedInput, validFileBytes, validInput, validReply, validUploadPart, validUploadStart, validUnwatchReply, validWatchAck, validWatchInput, watchEvent } from './validation'

export type { GroupWatchEvent } from '../../shared/groups'

const errors = new Set([
  'invalid',
  'invalid_request',
  'invalid_name',
  'pairing_failed',
  'unavailable',
  'unsupported',
  'access_denied',
  'busy',
  'stale_revision',
  'readers_changed',
  'readers_not_ready',
  'approval_void',
  'owner_changed',
  'cannot_check',
  'not_available',
  'earlier_access',
  'id_conflict',
  'limit',
  'trust_failed',
  'changed',
  'blocked_address',
  'not_confirmed',
  'storage_unavailable',
  // The message a file was asked of expired, or an upload did.
  'gone',
  // Group management: a page or operation this client cannot use with this server.
  'update_required',
  // The Group's server is too old for this app.
  'server_update_required',
  // What a bot answers has other words by now, or is gone.
  'question_changed',
  'question_removed',
  'question_answered',
  // Version 2: command status, joins and invitations.
  'unknown_operation',
  'uncertain',
  'expired',
  'not_found',
  'existing',
  // Hosted Groups (issue #3287 D3).
  'pass_required',
  'pass_invalid',
  'pass_expired',
  'stale_generation',
  // A watch that asked to go on from more than the server holds.
  'reset_required',
  // Self-hosted account-wide membership (mousse-spaces#156; access_denied is already listed above).
  'issuer_suspended',
  'ticket_unknown',
  'current_list_needed',
  'fresh_proof_invalid',
  'tag_key_mismatch',
  'handoff_needed',
  'suspended',
  'revoked',
  'unreachable'
])
/** That a send can be repeated later is a field of it, never a callable method. */
const forwarded: readonly GroupCapability[] = [...methods, GROUP_WATCH, 'groups.send.recoverable', 'groups.send.guarded']

function failure(code = 'unavailable') {
  return new DomainRpcError(code, 'Group request could not be completed')
}

/** What shows a channel and answers the person in it. For the one on screen these go ahead of all else (`Session.advance`). */
const OF_CHANNEL: ReadonlySet<string> = new Set<GroupMethod | 'groups.audience'>([
  'groups.info', 'groups.channels.info', 'groups.open', 'groups.history', 'groups.messages.get', 'groups.messages.read', 'groups.audience', 'groups.send',
  'groups.react', 'groups.messages.edit', 'groups.messages.remove', 'groups.messages.answer'
])
/** What others may go ahead of. Anything else is a change, also one this list does not know: nothing of its Group passes it. */
const PASSABLE: ReadonlySet<string> = new Set([
  'groups.list', 'groups.info', 'groups.channels.info', 'groups.open', 'groups.history', 'groups.messages.get', 'groups.messages.read', 'groups.audience',
  'groups.features', 'groups.watch', 'groups.approvals.list', 'groups.private.list', 'groups.private.channels', 'groups.owner.session',
  'groups.pending.list', 'groups.bots.list', 'groups.bots.pending', 'groups.personal.list', 'groups.requests.list',
  'groups.roles.list', 'groups.rights.read', 'groups.receipts.list', 'groups.files.read', 'groups.picture.read'
])
/** Nobody is kept waiting by these: everything else goes first. */
const LAST: ReadonlySet<string> = new Set(['groups.picture.read'])
/** So many go ahead in a row while others wait. Then the one that waits longest has its turn. */
const AHEAD = 8

/** A reply that took this long says, in the log, how much of it was the wait for the pipe and how much the client. */
const SLOW_REPLY_MS = 5_000

function slowReply({ op, queued, written }: { op: string; queued: number; written?: number }) {
  const now = Date.now()
  if (now - queued < SLOW_REPLY_MS) return
  // Method names only: nothing about the Group or its people.
  console.warn('[groups] slow reply', { op, pipeWaitMs: (written ?? now) - queued, clientMs: written ? now - written : 0 })
}

/** The child's operations for Groups hosted by Mousse Plus. Never offered to a window. */
export const MANAGED_OPS = ['groups.create', 'groups.create.status', 'groups.pass.supply'] as const
// Only the local responder service uses the bot key. None of these calls is in the window's method list.
type ResponderOp = 'groups.bots.register' | 'groups.bots.look' | 'groups.bots.list' | 'groups.bots.mentions' | 'groups.bots.reply' | 'groups.bots.reply.status' | 'groups.bots.check'
const roleOps = ['groups.roles.list', 'groups.roles.save', 'groups.roles.remove'] as const
const rightOps = ['groups.rights.read', 'groups.rights.save', 'groups.rights.agree', 'groups.receipts.list'] as const
const permissionOps = [...roleOps, ...rightOps, 'groups.features', 'groups.commands.status'] as const
export type ManagedOp =
  | PersonalOp
  | (typeof permissionOps)[number]
  | ResponderOp
  | (typeof MANAGED_OPS)[number]
  | 'groups.account'
  | 'groups.issuers.set'
  | 'groups.hosted.sync'
  | 'groups.hosted.clear'
  | GroupFileOp
  | GroupPictureOp

/**
 * `{"ev":"pass.needed"}`: the child wants a Space pass. It never carries a private key or a pass. A join or a joined
 * Group names the public key the pass binds (`devicePublicKey`); a creation's key is in MMS's own journal.
 */
export type DevicePassNeeded = {
  purpose: 'open' | 'initialize' | 'join'
  groupId?: string
  spaceId?: string
  creationOpId?: string
  joinOpId?: string
  devicePublicKey?: string
  inviteId?: string
}
export type PassNeeded = DevicePassNeeded | {
  purpose: 'bot'
  groupId: string
  spaceId: string
  botKeyHash: string
  botPublicKey: string
  /** Captured here before a renewal can queue behind another one. Never taken from the child. */
  generation: number
}
export type PassBrokerFn = (events: PassNeeded[]) => Promise<void>

/** Asked right before a request is written, each time it is: after its wait in the queue, and again before a resend. */
export interface GroupSendGuard {
  /** Whether it may still go out, as far as this computer knows. When it throws, it may not. */
  still(): boolean
}

const withdrawn = ({ still }: GroupSendGuard) => {
  try {
    if (still()) return undefined
  } catch {
    // It can't be told, so it is not sent.
  }
  return failure('withdrawn')
}

/** A refusal with the events the child wrote just before it. */
class Refused extends DomainRpcError {
  constructor(
    code: string,
    readonly events: PassNeeded[]
  ) {
    super(code, 'Group request could not be completed')
  }
}

const ID = /^[0-9a-f]{32}$/u
const PUBKEY = /^04[0-9a-f]{128}$/u
const HANDLE = /^[A-Za-z0-9_-]{1,128}$/u
function passNeeded(value: Record<string, unknown>, generation: () => number): PassNeeded | undefined {
  const { ev, purpose, groupId, spaceId, creationOpId, joinOpId, devicePublicKey, inviteId, ...rest } = value
  if (ev === 'pass.needed' && purpose === 'bot') {
    const { botKeyHash, botPublicKey } = value
    if (
      Object.keys(value).length !== 6 ||
      typeof groupId !== 'string' || !HANDLE.test(groupId) ||
      typeof spaceId !== 'string' || !ID.test(spaceId) ||
      typeof botKeyHash !== 'string' || !/^[0-9a-f]{64}$/u.test(botKeyHash) ||
      typeof botPublicKey !== 'string' || !PUBKEY.test(botPublicKey)
    ) return undefined
    return { purpose, groupId, spaceId, botKeyHash, botPublicKey, generation: generation() }
  }
  if (
    ev !== 'pass.needed' ||
    Object.keys(rest).length ||
    (purpose !== 'open' && purpose !== 'initialize' && purpose !== 'join')
  )
    return undefined
  if (groupId !== undefined && (typeof groupId !== 'string' || !HANDLE.test(groupId))) return undefined
  for (const id of [spaceId, creationOpId, joinOpId, inviteId])
    if (id !== undefined && (typeof id !== 'string' || !ID.test(id))) return undefined
  if (devicePublicKey !== undefined && (typeof devicePublicKey !== 'string' || !PUBKEY.test(devicePublicKey))) return undefined
  if (!spaceId && purpose !== 'initialize') return undefined
  switch (purpose) {
    case 'initialize':
      if (!creationOpId || joinOpId || devicePublicKey || inviteId) return undefined
      break
    case 'join':
      // An application: its journaled operation, key and the invitation the pass must bind.
      if (!joinOpId || !devicePublicKey || !inviteId || groupId || creationOpId) return undefined
      break
    case 'open':
      // A creation's open names its operation; a join's names its operation and key; a joined Group names its key.
      if (inviteId || (creationOpId && (joinOpId || devicePublicKey))) return undefined
      if (joinOpId && !devicePublicKey) return undefined
  }
  return {
    purpose,
    ...(groupId ? { groupId: groupId as string } : {}),
    ...(spaceId ? { spaceId: spaceId as string } : {}),
    ...(creationOpId ? { creationOpId: creationOpId as string } : {}),
    ...(joinOpId ? { joinOpId: joinOpId as string } : {}),
    ...(devicePublicKey ? { devicePublicKey: devicePublicKey as string } : {}),
    ...(inviteId ? { inviteId: inviteId as string } : {})
  }
}

const PIPE_VERSION = 2
/** The client can answer in parts, so a large Group's people and bots are not limited by one frame. */
const REPLY_PARTS = 'groups.reply.parts'
/** The client takes a request in parts, so one save can name everyone in a large Group. */
const REQUEST_PARTS = 'groups.request.parts'
const calendarOperations = ['groups.wake.verified', 'groups.wake.open', 'groups.owner.receipts.record'] as const
type CalendarOperation = typeof calendarOperations[number]

function hello(
  value: unknown,
  declared: boolean
): value is { version: typeof PIPE_VERSION; capabilities: GroupCapability[]; abilities?: GroupDeviceAbility[] } {
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).length !== (declared ? 3 : 2) ||
    !('version' in value) ||
    value.version !== PIPE_VERSION ||
    !('capabilities' in value)
  )
    return false
  const caps = value.capabilities
  // Keep unknown operation names in the child's list. Windows get only the operations they can use.
  const capsOk =
    Array.isArray(caps) &&
    // Any number of them: a client that offers more is not refused for it. The pipe's frame and its parts bound the reply.
    new Set(caps).size === caps.length &&
    caps.every((cap) => typeof cap === 'string' && cap.length <= 64 && /^groups(?:\.[a-z][a-z0-9_]*)+$/u.test(cap))
  if (!capsOk) return false
  if (!declared) return true
  if (!('abilities' in value) || !Array.isArray(value.abilities)) return false
  const known = new Set<string>(GROUP_DEVICE_ABILITIES)
  const abilities = value.abilities
  return (
    abilities.every((a): a is GroupDeviceAbility => typeof a === 'string' && known.has(a)) &&
    abilities.every((a, i) => i === 0 || abilities[i - 1]! < a)
  )
}

type WatchAck = Omit<GroupWatchReply, 'groupId' | 'channels'> & {
  channels: AckedChannel[]
  watchId?: string
  /** The client was asked for `uncapped` and says it later, always, as a change on this watch. */
  uncappedFollows?: boolean
}

type Pending = {
  id: number
  op: string
  /** The Group and channel it is about, if it names them. */
  groupId?: string
  channelId?: string
  /** When it was queued, and when it was written to the client: the wait for the pipe and the client's own time. */
  queued: number
  written?: number
  events: PassNeeded[]
  /** The pieces of a reply too large for one frame that have come so far. */
  parts?: string[]
  frame: () => Uint8Array
  accept: (result: unknown, events: PassNeeded[]) => void
  reject: (error: DomainRpcError) => void
  // Asked right before it is written: why it must not be (its window closed, or it was taken back).
  hold?: () => DomainRpcError | undefined
}

type Reply<T> = { result: T; events: PassNeeded[] }
/** Who asked `groups.features`. */
type Asker = { valid: (value: unknown) => boolean; hold?: Pending['hold']; resolve: (reply: Reply<unknown>) => void; reject: (error: DomainRpcError) => void }
type Offer = { pending?: Pending; askers: Asker[] }

// All request IDs and callbacks belong to one process, including its handshake.
class Session {
  private readonly replies = new Replies()
  // Every call waits here, however many there are; none is refused for their number. They go in order, but for those of
  // the channel on screen (`advance`).
  // Only the first queued call can have a live deadline and receive a reply.
  private readonly queue: Pending[] = []
  /** The `groups.features` asked last, by its input (`offer`). */
  private readonly offers = new Map<string, Offer>()
  private timer?: NodeJS.Timeout
  private next = 1
  /** How many went ahead of the one that waits longest since it last was the turn of such a one. */
  private ahead = 0
  private readonly ready: Promise<{ result: { capabilities: GroupCapability[] } }>
  private stopped = false
  offersInvites = false
  /** mousse-spaces#152 (docs/groups-wire-caps.md): the client writes past the old limits where a Group's server takes it. */
  offersLimits = false
  /** Confirmed owner device abilities this client will announce in each Group. */
  declaredAbilities: ReadonlySet<GroupDeviceAbility> = new Set()
  private inParts = false
  private asksInParts = false
  private finish!: () => void
  private readonly done = new Promise<void>((resolve) => {
    this.finish = resolve
  })
  private deadline?: NodeJS.Timeout

  constructor(
    private readonly child: GroupChild,
    private readonly invalidate: () => void,
    released: () => void,
    private readonly events: {
      push(event: Record<string, unknown>): boolean
      linkGeneration(): number
      passNeeded(event: PassNeeded): void
      stopped(): void
      /** Whether a window has that channel on screen, or without a channel, one of that Group. */
      onScreen(groupId: string, channelId?: string): boolean
    },
    private readonly offersUncapped = false
  ) {
    child.on('error', this.stop)
    child.stdin.on('error', this.stop)
    child.stdout.on('error', this.stop)
    child.stdout.once('end', this.stop)
    child.stdout.once('close', this.stop)
    child.stdout.on('data', (bytes: Buffer) => {
      if (this.stopped) return
      try {
        this.replies.push(bytes, (value) => this.receive(value))
      } catch {
        this.stop()
      }
    })
    child.once('close', () => {
      this.retire()
      clearTimeout(this.deadline)
      this.finish()
      released()
    })
    const helloInput = this.offersUncapped
      ? { version: PIPE_VERSION, abilities: [...GROUP_DEVICE_ABILITIES] }
      : { version: PIPE_VERSION }
    this.ready = this.exchange('hello', helloInput, (value): value is { capabilities: GroupCapability[] } => {
      if (!hello(value, this.offersUncapped)) return false
      this.offersInvites = value.capabilities.includes('groups.invite')
      this.offersLimits = (value.capabilities as string[]).includes(LIMITS)
      this.inParts = (value.capabilities as string[]).includes(REPLY_PARTS)
      this.asksInParts = (value.capabilities as string[]).includes(REQUEST_PARTS)
      this.declaredAbilities = new Set(value.abilities ?? [])
      if (this.offersUncapped) console.info('[groups] abilities declared', { taken: [...this.declaredAbilities] })
      else console.info('[groups] abilities not declared (client does not support them)')
      return true
    })
  }

  /** Every operation the client listed, including ones MMS uses itself and never forwards. */
  async listed(): Promise<string[]> {
    const {
      result: { capabilities }
    } = await this.ready
    if (this.stopped) throw failure()
    return capabilities
  }

  async capabilities(): Promise<GroupCapability[]> {
    // Only operations MMS forwards reach a window.
    const caps = await this.listed()
    const visible = caps.filter((cap): cap is GroupCapability => forwarded.includes(cap as GroupCapability))
    if (caps.includes('groups.audience') && chatMethods.every((m) => caps.includes(m)))
      visible.push('groups.audience', 'groups.features')
    return visible
  }

  async call<T>(
    method: GroupMethod | ManagedOp | PrivateOp | PublicationOp | CalendarOperation | DraftOp | 'groups.wake.take' | 'groups.audience',
    input: unknown,
    requireChat: boolean,
    valid: (value: unknown) => value is T,
    guard?: GroupSendGuard,
    signal?: AbortSignal,
    beforeWrite?: () => DomainRpcError | undefined
  ): Promise<{ result: T; events: PassNeeded[] }> {
    let capabilities: GroupCapability[]
    try {
      capabilities = (await this.ready).result.capabilities
    } catch (error) {
      // Nothing else is written before the handshake is answered.
      throw failure((error as DomainRpcError).code)
    }
    if (this.stopped) throw failure()
    // A GUI must not enter a channel that its client cannot read or send to.
    if (
      !(capabilities as string[]).includes(method) ||
      (requireChat && !chatMethods.every((m) => capabilities.includes(m)))
    )
      throw failure('unsupported')
    // Bots' looks are asked for only of a client that knows them: another refuses the field.
    let sent = input
    if (method === 'groups.info' && !(capabilities as string[]).includes(BOT_LOOKS)) {
      const { includeLook: _, ...plain } = input as GroupCalls['groups.info'][0]
      sent = plain
    }
    const hold = guard || beforeWrite
      ? () => (guard ? withdrawn(guard) : undefined) ?? beforeWrite?.()
      : undefined
    const reply = await (method === 'groups.features' && !signal ? this.offer(sent, valid, hold) : this.exchange(method, sent, valid, hold, signal))
    if (this.stopped) throw failure()
    return reply
  }

  /**
   * `groups.features`, which many parts of the app ask at once when a Group changes. Who asks while the very same question
   * waits last in the queue gets that answer: it is asked only after that and with nothing in between, so it is what one of
   * its own would say. Even a read in between could change it. A question already with the client is never shared.
   *
   * Each guard is asked right before the question is written. Who may not have it any more leaves then, for good, and it is
   * not written when nobody is left. The first of the others has the reply as if it had asked alone, with an error or a pass
   * in it. In that case the rest are next with a question of their own, before all that was asked later.
   */
  private offer<T>(input: unknown, valid: (value: unknown) => value is T, hold?: Pending['hold']): Promise<Reply<T>> {
    const key = JSON.stringify(input)
    return new Promise((resolve, reject) => {
      const asker: Asker = { valid, hold, resolve: resolve as Asker['resolve'], reject }
      const waiting = this.offers.get(key)
      if (waiting?.pending && waiting.pending.written === undefined && this.queue.at(-1) === waiting.pending) waiting.askers.push(asker)
      else this.askOffer(key, input, [asker])
    })
  }

  /** `next`: right after what the client has now, not last. */
  private askOffer(key: string, input: unknown, askers: Asker[], next = false) {
    const offer: Offer = { askers }
    const over = () => {
      if (this.offers.get(key) === offer) this.offers.delete(key)
    }
    if (!next) this.offers.set(key, offer)
    offer.pending = this.enqueue('groups.features', input, {
      hold: () => {
        let refused: DomainRpcError | undefined
        offer.askers = offer.askers.filter((one) => {
          const held = one.hold?.()
          if (held) one.reject((refused = held))
          return !held
        })
        return offer.askers.length ? undefined : refused
      },
      accept: (value, events) => {
        const [first, ...rest] = offer.askers
        if (!first?.valid(value)) throw failure()
        over()
        first.resolve({ result: value, events })
        if (events.length) return void (rest.length && this.askOffer(key, input, rest, true))
        for (const one of rest) {
          const held = one.hold?.()
          if (held) one.reject(held)
          else one.resolve({ result: structuredClone(value), events: [] })
        }
      },
      reject: (error) => {
        over()
        const [first, ...rest] = offer.askers
        first?.reject(error)
        if (this.stopped) for (const one of rest) one.reject(error)
        else if (rest.length) this.askOffer(key, input, rest, true)
      }
    }, next)
  }

  /** What a Group's server takes, as far as this client offers to write it too. Neither: the old limits. */
  heard(limits?: GroupLimits): GroupLimits | undefined {
    const unbounded = this.offersLimits && !!limits?.unbounded
    const longBody = this.offersLimits && !!limits?.longBody
    return unbounded || longBody ? { unbounded, longBody } : undefined
  }

  /** Whether every enrolled device of this owner reads past old caps, as far as this client declared and supports it. */
  heardUncapped(uncapped?: GroupUncapped): GroupUncapped | undefined {
    const approvals = this.offersUncapped && this.declaredAbilities.has('approvals-uncapped') && !!uncapped?.approvals
    const botText = this.offersUncapped && this.declaredAbilities.has('bot-text-uncapped') && !!uncapped?.botText
    return approvals || botText ? { approvals, botText } : undefined
  }

  async watch(
    input: GroupWatchInput,
    install: (ack: WatchAck) => void,
    signal: AbortSignal,
    from?: WatchFrom
  ): Promise<PassNeeded[]> {
    const {
      result: { capabilities }
    } = await this.ready
    if (this.stopped) throw failure()
    if (!capabilities.includes(GROUP_WATCH)) throw failure('unsupported')
    // A window that closed meanwhile must not take one of the client's slots.
    if (signal.aborted) throw failure()
    const places = Object.entries(from?.places ?? {}).filter(([channelId]) => input.channelIds.includes(channelId))
    const request = {
      ...input,
      ...(places.length ? { places: Object.fromEntries(places) } : {}),
      ...(from?.revision ? { revision: from.revision } : {}),
      // mousse-spaces#206: what the Group's server takes is said only to a watch that asks for it.
      ...(this.offersLimits ? { limits: true } : {}),
      // mousse-spaces#251: owner-device uncapped gates are said only to a watch that asks for them.
      ...(this.offersUncapped ? { uncapped: true } : {})
    }
    // `accept` below is a method of its own object: what this client takes is read from the session itself.
    const heard = (limits?: GroupLimits) => this.heard(limits)
    const heardUncapped = (uncapped?: GroupUncapped) => this.heardUncapped(uncapped)
    const asksUncapped = this.offersUncapped
    return new Promise((resolve, reject) => {
      this.enqueue(GROUP_WATCH, request, {
        hold: () => (signal.aborted ? failure() : undefined),
        reject,
        accept(ack, events) {
          if (!validWatchAck(input, ack)) throw failure()
          // The next frame in this pipe read can already be a change or a revocation for this watch.
          // Install the reply while parsing it, before the caller's promise can resume.
          const uncapped = heardUncapped(ack.uncapped)
          install({
            channels: ack.channels,
            revision: ack.revision,
            // Only from a client that offers it: what this Group's server takes, as heard on this very watch.
            ...(heard(ack.limits) ? { limits: heard(ack.limits) } : {}),
            ...(uncapped ? { uncapped } : {}),
            ...(asksUncapped && !ack.uncapped ? { uncappedFollows: true } : {}),
            watchId: ack.watchId
          })
          resolve(events)
        }
      })
    })
  }

  /**
   * End this client's watch of a Group, when the client offers `groups.unwatch` (newer clients): `null` without it,
   * `false` when the client held no watch; after `true` its `ended` with `unwatched` follows.
   */
  async unwatch(groupId: string): Promise<boolean | null> {
    const {
      result: { capabilities }
    } = await this.ready
    if (this.stopped) throw failure()
    if (!(capabilities as string[]).includes(GROUP_UNWATCH)) return null
    const { result: reply } = await this.exchange(GROUP_UNWATCH, { groupId }, (value) => validUnwatchReply(groupId, value))
    return reply.unwatched
  }

  private exchange<T>(
    op: GroupMethod | ManagedOp | PrivateOp | PublicationOp | CalendarOperation | DraftOp | 'groups.wake.take' | 'groups.audience' | 'hello' | typeof GROUP_WATCH | typeof GROUP_UNWATCH,
    input: unknown,
    valid: (value: unknown) => value is T,
    hold?: Pending['hold'],
    signal?: AbortSignal
  ): Promise<{ result: T; events: PassNeeded[] }> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(failure())
      const abort = () => pending && this.withdraw(pending)
      const done = () => signal?.removeEventListener('abort', abort)
      const pending = this.enqueue(op, input, {
        accept(value, events) {
          done()
          if (!valid(value)) throw failure()
          resolve({ result: value, events })
        },
        reject(error) {
          done()
          reject(error)
        },
        // Asked right before it is written: one taken back meanwhile is never written, even before its listener ran.
        hold: () => (signal?.aborted ? failure() : hold?.())
      })
      // Refused at once (too large, or the client stopped): nothing is left to take back.
      if (pending && this.queue.includes(pending)) signal?.addEventListener('abort', abort, { once: true })
    })
  }

  /**
   * A request nobody waits for any more. One still waiting its turn only leaves the queue: the others go on. One the client
   * already has ends this client, as its answer could not be told from the next one's.
   */
  private withdraw(pending: Pending) {
    const at = this.queue.indexOf(pending)
    if (at < 0) return
    if (at === 0 && this.timer) return this.stop()
    this.queue.splice(at, 1)
    pending.reject(failure())
    this.dispatch()
  }

  /** `next`: right after the request the client has now, before all others that wait. */
  private enqueue(op: string, input: unknown, settle: Pick<Pending, 'accept' | 'reject' | 'hold'>, next = false): Pending | undefined {
    if (this.stopped || this.next > 0xffffffff) {
      this.stop()
      settle.reject(failure())
      return
    }
    const id = this.next++
    const { groupId, channelId } = (input ?? {}) as Record<string, unknown>
    const about = { ...(typeof groupId === 'string' ? { groupId } : {}), ...(typeof channelId === 'string' ? { channelId } : {}) }
    const pending: Pending = { id, op, ...about, queued: Date.now(), events: [], frame: () => command(id, op, input, { replyParts: this.inParts, requestParts: this.asksInParts }), ...settle }
    this.queue.splice(next ? (this.timer ? 1 : 0) : this.queue.length, 0, pending)
    this.dispatch()
    return pending
  }

  /**
   * Chooses what the client gets next: the first request of a channel on screen, else the one that waits longest. None
   * goes ahead of a waiting change of its own Group, and a change without a Group may be of any.
   */
  private advance() {
    for (let n = this.queue.length; n > 1 && LAST.has(this.queue[0]!.op) && this.queue.some((one) => !LAST.has(one.op)); n--) this.queue.push(this.queue.shift()!)
    const changing = new Set<string>()
    for (const [at, { op, groupId, channelId }] of this.queue.entries()) {
      if (groupId && !changing.has(groupId) && OF_CHANNEL.has(op) && this.events.onScreen(groupId, channelId)) {
        // Nobody waits longer, or one has waited long enough.
        if (!at || this.ahead === AHEAD) break
        this.ahead++
        this.queue.unshift(...this.queue.splice(at, 1))
        return
      }
      if (PASSABLE.has(op)) continue
      if (!groupId) break
      changing.add(groupId)
    }
    this.ahead = 0
  }

  private dispatch() {
    // Asked right before each write: a request held back is never sent.
    let frame: Uint8Array | undefined
    while (!this.stopped && !this.timer && this.queue[0]) {
      this.advance()
      let held = this.queue[0].hold?.()
      if (!held) {
        try {
          frame = this.queue[0].frame()
          break
        } catch {
          // Too large for one frame. Only this request is refused: the client never saw it.
          held = failure('limit')
        }
      }
      this.queue.shift()!.reject(held)
    }
    const request = this.queue[0]
    if (this.stopped || this.timer || !request || !frame) return
    // Hello opens the profile and can rewrite it once after an upgrade. Allow the client's full startup deadline.
    const timeoutMs = request.id === 1 ? 45_000 : 35_000
    this.timer = setTimeout(() => {
      console.warn('[groups] request timed out; stopping client', {
        op: request.id === 1 ? 'hello' : 'request'
      })
      this.stop()
    }, timeoutMs)
    request.written = Date.now()
    try {
      this.child.stdin.write(frame)
    } catch {
      console.warn('[groups] request write failed; stopping client')
      this.stop()
    }
  }

  private receive(value: unknown) {
    // Version 2 events. `groups.changed` comes from a watch between replies; `pass.needed` joins the in-flight request
    // when one is waiting, or is answered directly by the pass broker when idle (e.g. live-watch renewal).
    if (value && typeof value === 'object' && !Array.isArray(value) && 'ev' in value && !('re' in value)) {
      const raw = value as Record<string, unknown>
      const event = raw.ev === 'groups.changed' || raw.ev === 'groups.wake' ? undefined : passNeeded(raw, this.events.linkGeneration)
      if (event) {
        const request = this.queue[0]
        if (this.timer && request) {
          if (request.events.length >= 16) throw failure()
          request.events.push(event)
        } else {
          this.events.passNeeded(event)
        }
      } else if (!this.events.push(raw)) throw failure()
      return
    }
    const joined = !!value && typeof value === 'object' && 'part' in value
    if (joined) {
      value = this.join(value as Record<string, unknown>)
      if (!value) return
    }
    if (
      !value ||
      typeof value !== 'object' ||
      Object.keys(value).length !== 2 ||
      !('re' in value) ||
      typeof value.re !== 'number'
    )
      throw failure()
    const request = this.queue[0]
    if (!this.timer || !request || request.id !== value.re) throw failure()
    // A reply that began in parts ends in parts.
    if (request.parts && !joined) throw failure()
    if ('result' in value) request.accept(value.result, request.events)
    else if ('error' in value && typeof value.error === 'string' && errors.has(value.error))
      request.reject(new Refused(value.error, request.events))
    else throw failure()
    clearTimeout(this.timer)
    this.timer = undefined
    this.queue.shift()
    slowReply(request)
    if (value.re === 1 && 'error' in value) this.stop()
    // Finish parsing this batch before another ID becomes eligible for a reply.
    else if (this.queue.length) queueMicrotask(() => this.dispatch())
  }

  /** Keeps one piece of a large reply; the last one gives the whole reply. */
  private join(piece: Record<string, unknown>): { re: unknown; result: unknown } | undefined {
    const request = this.queue[0]
    if (
      !this.inParts ||
      !this.timer ||
      !request ||
      request.id !== piece.re ||
      Object.keys(piece).length !== 4 ||
      // Text without one of its parts can still be valid JSON: a Group with people missing.
      piece.n !== (request.parts?.length ?? 0) ||
      typeof piece.part !== 'string' ||
      !piece.part ||
      typeof piece.more !== 'boolean'
    )
      throw failure()
    ;(request.parts ??= []).push(piece.part)
    return piece.more ? undefined : { re: piece.re, result: JSON.parse(request.parts.join('')) }
  }

  /** It takes nothing more. */
  get over(): boolean {
    return this.stopped
  }

  private retire() {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.timer)
    for (const request of this.queue) request.reject(failure())
    this.queue.length = 0
    this.events.stopped()
    this.invalidate()
  }

  // A lost send is uncertain. Never replay it or generate another message ID.
  readonly stop = () => {
    if (this.stopped) return
    this.retire()
    this.deadline = setTimeout(() => {
      try {
        this.child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      this.finish()
    }, 1000)
    this.child.stdin.destroy()
    try {
      this.child.kill()
    } catch {
      /* force termination at the shutdown deadline */
    }
  }

  close() {
    this.stop()
    return this.done
  }
}

/** The client's watch of one Group, and the local windows (by connection) its changes go to. */
type Watch = {
  session: Session
  input: GroupWatchInput
  // What was seen of each channel and of the Group so far: a renewed watch goes on from there.
  channels: GroupWatchReply['channels']
  // The newest number of a channel before the changes that are still arriving for it.
  known: Map<string, string>
  revision?: string
  ready: Promise<void>
  // A permission event can invalidate a pending editor read without changing the revision.
  permissionEpoch?: symbol
  // Set while it is replaced by one with more channels: the old one's tag, whose end is not this watch's.
  replacing?: { watchId?: string }
  windows: Map<string, (event: GroupWatchEvent) => void>
  // Cancels the queued client call once every window waiting on it closed.
  cancel: AbortController
  waiting: number
  // The client's tag for this watch (newer clients), so an older watch's frames are not taken for it.
  watchId?: string
  // What its server takes past the old limits, on this watch, from a client that offers it (`groupMentionsFit`).
  limits?: GroupLimits
  // Whether every enrolled device of this owner reads past old caps, on this watch.
  uncapped?: GroupUncapped
  // Set while the client has not said `uncapped` on this watch yet. It always does, or the watch ends or is replaced.
  untold?: Promise<void>
  tell?: () => void
  // Set while renewing a watch that ended with a pass error, and bounded to avoid retry loops.
  renewing?: boolean
  passRenewals?: number
  // Set while `groups.unwatch` ends it; a new watch of the Group waits for that.
  leaving?: Promise<void>
  left?: () => void
}
const ofMessages = (event: GroupWatchEvent): event is Extract<GroupWatchEvent, { reason: GroupMessagesEvent['reason'] }> => event.reason === 'messages' || event.reason === 'reset' || event.reason === 'read'
const PASS_END_CODES = new Set(['pass_required', 'pass_expired', 'pass_invalid'])
/** A watch that can't go on says these itself, whatever ended the one before. */
const LOST = new Set(['access_denied', 'reset_required'])
/** Failures that can pass: what was asked is worth asking once more when something changed. */
const CAN_PASS = new Set(['unavailable', 'busy', 'storage_unavailable', 'access_denied', 'pass_required', 'pass_expired', 'pass_invalid', 'stale_generation'])
/** Those that say something about the way to the Group's server, or the server itself. `storage_unavailable` is about this computer's own files. */
const OF_SERVER = new Set(['unavailable', 'busy'])
/**
 * The Group's own server does not answer: it is off, or another server that this computer does not trust took its
 * address (`trust_failed`), which is never used in its place. Asked for until it answers (`SilentGroups`).
 */
const SILENT = new Set([...OF_SERVER, 'trust_failed'])
/** How long one request uploads before it answers how far it came. */
const UPLOAD_MS = 5_000
const REVIVE_FIRST_MS = 2_000
const REVIVE_LONGEST_MS = 60_000
const TERMINAL_DENIAL_CODES = new Set([
  'access_denied',
  'revoked',
  'unlinked',
  'unauthorized',
  'forbidden',
  'not_linked',
  'not_plus'
])
/** mousse-spaces#152 (docs/groups-wire-caps.md): the client writes past the old limits where a Group's server takes it. */
const LIMITS = 'groups.limits'
/** Not advertised to windows: MMS ends a client watch nobody shows any more, when the client offers this. */
const GROUP_UNWATCH = 'groups.unwatch'
/** A client with this reads bots' looks in `groups.info`, and sets one for the bot's owner. */
const BOT_LOOKS = 'groups.bots.look'
/** Where a watch stopped: how far its updates of each channel came, and the Group's revision. */
type WatchFrom = { places: Record<string, string>; revision?: string }

export class GroupService {
  private session?: Session
  readonly phoneReviews = new PhoneReviews()
  private personalProfile?: PersonalProfile
  private readonly calendarLogins = new WeakMap<CalendarSettingsScope, string>()
  private readonly trackedPhones = new WeakMap<AbortSignal, Set<string>>()
  private readonly computerAdds = new Map<string, ComputerFlight>()

  setPersonalProfile(profile: PersonalProfile) {
    if (this.personalProfile !== profile) this.stopDrafts()
    if (this.personalProfile !== profile) for (const entry of this.calendars.values()) entry.close()
    this.personalProfile = profile
  }

  async phoneAvailable() {
    if (!this.personalProfile || this.disposed) return false
    const caps = await this.listed()
    return privateCapabilities(caps) && [...admissionOps, ...phoneOps, 'groups.roles.list',
      'groups.rights.read', 'groups.rights.save'].every(key => caps.includes(key))
  }

  async phoneRequest(method: string, raw: unknown, peer: PhonePeer) {
    if (!validPhoneProposal(method, raw) || peer.agent !== false || peer.caller.fullControl !== true ||
        peer.caller.starter !== peer.caller.node || peer.lifetime.aborted || !peer.evidence()) throw failure('not_available')
    const input = structuredClone(raw) as { memberId: string }
    const groupId = await this.groupOfMember(input.memberId, peer.lifetime)
    const session = await this.permissionSession(groupId, peer.lifetime)
    if (!session?.still() || !session.roles || !session.rights) throw failure('not_available')
    const reader = await this.privateSession(groupId, peer.lifetime)
    if (!reader || reader.lifetime.aborted) throw failure('not_available')
    const owner = await this.liveOwner(groupId, session, reader.lifetime)
    if (!owner) throw failure('not_available')
    const roles = createRoleHandlers({
      ...session, groupId,
      current: async signal => {
        const info = await this.call('groups.info', { groupId }, signal, true)
        if (info.groupId !== groupId || !session.still() ||
            (session.watchRevision !== undefined && BigInt(info.revision) < BigInt(session.watchRevision)))
          throw failure('cannot_check')
        return { revision: info.revision, role: info.role, botIds: [] }
      }
    })
    const list = roles['groups.roles.list']
    if (!list) throw failure('not_available')
    return owner.phone(this.phoneReviews, peer, method, input, () => list({ groupId }, reader.lifetime))
  }

  async computerAvailable() {
    if (!this.personalProfile || this.disposed) return false
    const caps = await this.listed()
    return privateCapabilities(caps) && [...admissionOps, ...phoneOps,
      'groups.rights.read', 'groups.rights.save'].every(key => caps.includes(key))
  }

  async computerRequest(method: string, raw: unknown, peer: ComputerPeer) {
    if (!validComputerProposal(method, raw) || peer.agent !== false ||
        peer.caller.starter !== peer.caller.node || peer.lifetime.aborted || !peer.evidence()) throw failure('not_available')
    const input = structuredClone(raw) as { spaceId: string }
    const { spaceId } = input
    // Resolve the cross-device spaceId from state B already holds — never call groups.list, open, join, or enroll.
    const resolved = this.joinedGroupLookup?.(spaceId, this.discoveredIds) ?? { joining: false }
    if (peer.lifetime.aborted || !peer.evidence()) throw failure('not_available')
    if (resolved.joining) {
      throw new DomainRpcError('not_in_group', 'This computer is still joining this Group.', { joining: true })
    }
    const groupId = resolved.groupId
    if (!groupId || this.discoveredIds.has(groupId)) throw failure('not_in_group')
    let session
    try {
      session = await this.permissionSession(groupId, peer.lifetime)
    } catch (error) {
      if (peer.lifetime.aborted || !peer.evidence()) throw failure('not_available')
      const code = (error as { code?: string } | null)?.code
      if (code === 'access_denied' || code === 'not_found' || code === 'forbidden') throw failure('not_in_group')
      throw error
    }
    if (peer.lifetime.aborted || !peer.evidence()) throw failure('not_available')
    if (!session?.still() || !session.rights) throw failure('not_in_group')
    const reader = await this.privateSession(groupId, peer.lifetime)
    if (peer.lifetime.aborted || !peer.evidence()) throw failure('not_available')
    if (!reader || reader.lifetime.aborted) throw failure('not_in_group')
    const owner = await this.liveOwner(groupId, session, reader.lifetime)
    if (peer.lifetime.aborted || !peer.evidence()) throw failure('not_available')
    if (!owner) throw failure('not_in_group')
    return owner.computer(peer, spaceId, method, input, this.computerAdds)
  }

  async liveOwner(groupId: string, session: {
    ownerTools?: boolean; rights?: boolean; personalOps?: readonly string[]; still(): boolean
  }, lifetime: AbortSignal, draftOnly = false) {
    const profile = this.personalProfile
    const methods = session.personalOps
    if (!profile || !methods || !admissionOps.every(op => methods.includes(op))) return
    let release: (() => void) | undefined
    return livePersonal({
      profileId: this.profileId, groupId, lifetime,
      methods: session.ownerTools && session.rights ? [...methods, 'groups.owner.tools.observe'] : methods,
      current: () => session.still() && this.personalProfile === profile,
      calendars: identity => {
        if (draftOnly) return
        const previous = this.calendars.get(groupId)
        const scope = session.ownerTools && session.rights ? profile.calendarOwner?.({ ...identity }) : undefined
        const key = revisionFromValue(identity)
        const login = scope && this.calendarLogins.get(scope)
        if (!scope || scope.ownerId !== identity.owner || scope.groupId !== groupId ||
            scope.profileId !== this.profileId || scope.isolatedProfileId === identity.nativeProfile ||
            (login !== undefined && login !== key)) {
          previous?.close()
          return
        }
        if (previous?.scope !== scope || previous.key !== key || !previous.still()) {
          previous?.close()
          if (!this.bindCalendarOwner(scope, key)) return
          this.calendarLogins.set(scope, key)
        }
        const entry = this.calendars.get(groupId)
        release = entry?.close
        return entry?.settings.personal()
      },
      invalidateCalendars: () => release?.(),
      send: (op, input, signal, guard) => this.clientRequest(op, input, {
        still: () => !signal.aborted && !lifetime.aborted && session.still() && this.personalProfile === profile &&
          (!guard || guard())
      }),
      track: (period, binding, phoneIdentity) => {
        const tracked = this.trackedPhones.get(period) ?? new Set<string>()
        if (tracked.has(binding) || period.aborted) return
        this.trackedPhones.set(period, tracked)
        tracked.add(binding)
        period.addEventListener('abort', () => {
          if (this.disposed || this.personalProfile !== profile) return
          void this.clientRequest('groups.personal.phone.revoke', { binding, phoneIdentity, groupIds: [groupId] })
            .catch(() => this.readers.invalidate(groupId))
        }, { once: true })
      }
    }, profile)
  }
  private readonly personalOwners = new Map<string, { port: PersonalManagementPort; close(): void }>()
  private readonly calendars = new Map<string, {
    scope: CalendarSettingsScope
    key: string
    settings: NonNullable<ReturnType<typeof calendarSettings>>
    still: () => boolean
    close: () => void
  }>()
  private readonly readers = new PrivateSessions(groupId => {
    if (groupId === undefined) {
      for (const owner of this.personalOwners.values()) owner.close()
      for (const entry of this.calendars.values()) entry.close()
    } else {
      this.personalOwners.get(groupId)?.close()
      this.calendars.get(groupId)?.close()
    }
  })
  readonly delegationWakes: DelegationWakes
  private readonly watches = new Map<string, Watch>()
  private readonly passQueues = new Map<Session, { chain: Promise<void>; pending: number }>()
  private readonly discoveredIds = new Set<string>()
  /** Who the owner is in each Group this device is in, as last listed: not known of one that can't be read. None yet: no whole list was read. */
  private memberIds?: Map<string, string | undefined>
  /** The same of a list still being read. */
  private listing?: Map<string, string | undefined>
  /** The windows (`connection`) that nobody can see now. */
  private readonly away = new Set<string>()
  /** The channel each window (by its lifetime) opened last. */
  private readonly onScreen = new Map<AbortSignal, { groupId: string; channelId: string }>()
  private ignoredEvents = false
  private disposed = false
  /** A list was refused because the client had no time for it: the windows read theirs once it answers again. */
  private listRefused = false
  /** The Groups a request failed for in a way that can pass; `''` when it was for none. Cleared by `mayWorkNow`. */
  private readonly failedFor = new Set<string>()
  /** The Groups whose live connection was made again for such a failure, until a request for them works. */
  private readonly remade = new Set<string>()
  private readonly silent = new SilentGroups({
    ask: (groupId) =>
      this.call('groups.info', { groupId }).then(
        () => true,
        // A refusal is an answer too, and the row then says what is wrong.
        (error: unknown) => error instanceof DomainRpcError && (error.code === 'access_denied' || (!CAN_PASS.has(error.code) && !SILENT.has(error.code)))
      ),
    back: (groupId, list) => {
      if (this.disposed) return
      this.onAnswers(groupId)
      if (!list) return
      this.failedFor.clear()
      this.relist()
    }
  })
  /** The server of this Group answers again, after it did not. */
  onAnswers: (groupId: string) => void = () => {}
  private reviving?: NodeJS.Timeout
  private reviveWait = REVIVE_FIRST_MS
  /**
   * The requests in flight, however many: the client takes them all and answers them in order. One count per client
   * process, so those of an ended one are not counted for the next.
   */
  private inFlight = { active: 0 }

  constructor(
    readonly profileId: string,
    private readonly home: string,
    private readonly invalidate: (reason: 'send' | 'open' | 'list' | 'disconnect') => void,
    private readonly start: (home: string) => GroupChild | undefined = spawnGroupClient,
    private readonly installed: () => boolean = groupClientInstalled,
    private readonly provisioned: (home: string) => boolean = groupProfileProvisioned,
    private readonly extraMentions: boolean = SEND_EXTRA_MENTIONS,
    private readonly supportsUncapped: boolean = start === spawnGroupClient ? groupClientSupportsUncapped() : false
  ) {
    this.delegationWakes = new DelegationWakes(profileId)
  }

  private broker?: PassBrokerFn
  private hostedInvites?: () => boolean
  private linkGeneration?: () => number
  /** Who answers the child's `pass.needed` events. */
  setPassBroker(broker: PassBrokerFn | undefined, hostedInvites?: () => boolean, linkGeneration?: () => number) {
    this.broker = broker
    this.hostedInvites = hostedInvites
    this.linkGeneration = linkGeneration
  }

  private listFilter?: (groups: GroupSummary[]) => GroupSummary[]
  /** Which Groups of a list page this service answers with. */
  setListFilter(filter: (groups: GroupSummary[]) => GroupSummary[]) {
    this.listFilter = filter
  }

  private joinedGroupLookup?: (spaceId: string, discoveredIds: ReadonlySet<string>) => { groupId?: string; joining: boolean }
  /** Read-only reverse lookup from cross-device Space ID to this device's joined Group handle (no client call). */
  setJoinedGroupLookup(lookup: (spaceId: string, discoveredIds: ReadonlySet<string>) => { groupId?: string; joining: boolean }) {
    this.joinedGroupLookup = lookup
  }

  /** This device's own Group for a Space, never one it only heard of. No client call, and nothing is joined. */
  joinedHere(spaceId: string): { groupId?: string; joining: boolean } {
    const found = this.joinedGroupLookup?.(spaceId, this.discoveredIds) ?? { joining: false }
    return found.groupId && this.discoveredIds.has(found.groupId) ? { joining: found.joining } : found
  }

  /**
   * This device's own Group in which the owner is `memberId`, which their other devices know it by too. It only looks at
   * what was listed. Before anything was, such as without a window, it reads that list once.
   */
  private async groupOfMember(memberId: string, signal: AbortSignal): Promise<string> {
    let cursor: string | undefined
    if (!this.memberIds) {
      do cursor = (await this.call('groups.list', cursor ? { cursor } : {}, signal)).next
      while (cursor)
    }
    const own = [...(this.memberIds ?? [])]
    const found = own.filter(([, id]) => id === memberId)
    // A server makes these IDs, so one could copy another's: with two such Groups it is neither.
    if (found.length === 1) return found[0]![0]
    // One that can't be read now may be it.
    throw failure(found.length || !this.memberIds || own.some(([, id]) => !id) ? 'not_available' : 'not_in_group')
  }

  private gate?: () => Promise<void> | undefined
  /**
   * Asked before every request but the clear itself: what the request has to wait for, if anything. When that fails,
   * the request does too, so no Group is read, watched or changed.
   */
  setGate(gate: () => Promise<void> | undefined) {
    this.gate = gate
  }

  /** Waits for the gate. Callers ask it again right after: the account can have changed once more meanwhile. */
  private async opened(wait: Promise<void>, signal?: AbortSignal) {
    try {
      await wait
    } catch {
      throw failure()
    }
    if (this.disposed || signal?.aborted) throw failure()
  }

  /** Grows each time an account leaves, for a watch that is not yet with the client then. */
  private era = 0
  /**
   * The era each window (by its lifetime) last listed the Groups in. After an account left, a window sends nothing
   * before it listed them itself: what it holds may have been written under the account before.
   */
  private readonly listedIn = new WeakMap<AbortSignal, number>()

  /**
   * Ends the client process when it still works for someone: its unanswered requests fail and its watches end, so
   * nothing asked before this is answered after it. The next request starts a new one.
   */
  async retire(): Promise<void> {
    this.era++
    this.silent.clear()
    this.stopDrafts()
    this.delegationWakes.invalidate()
    this.readers.clear()
    this.discoveredIds.clear()
    this.memberIds = this.listing = undefined
    // An ending client tells the windows itself. An idle one keeps running, so they are told here.
    if (!this.inFlight.active && !this.watches.size) return this.changed()
    this.inFlight = { active: 0 }
    await this.session?.close()
  }

  /**
   * Whether the chat Group client ships with this app and this profile has a chat profile for it. Most installs and
   * profiles have neither, which is not an error: nothing is started and nothing is reported.
   */
  clientInstalled(): boolean {
    return this.installed() && this.provisioned(this.home)
  }

  /** Whether this app ships the chat Group client, whether or not this profile has a chat profile yet. */
  clientShipped(): boolean {
    return this.installed()
  }

  prepareLocalProfile() {
    if (!this.disposed && this.clientShipped() && !this.clientInstalled()) provisionEmptyProfile(this.home)
  }

  private readonly changed = (reason: 'send' | 'open' | 'list' | 'disconnect' = 'disconnect') => {
    try {
      this.invalidate(reason)
    } catch {
      // A failed display listener cannot veto shutdown or undo a confirmed write.
    }
  }

  private connect(): Session {
    if (!this.session) {
      let child: GroupChild | undefined
      try {
        child = this.start(this.home)
      } catch {
        throw failure()
      }
      if (!child) throw failure()
      const session: Session = new Session(
        child,
        this.changed,
        () => {
          if (this.session === session) this.session = undefined
        },
        {
          push: (event) => this.pushed(session, event),
          linkGeneration: () => this.linkGeneration?.() ?? 0,
          passNeeded: (event) => this.handlePassNeeded(session, event),
          stopped: () => this.ended(session),
          onScreen: (groupId, channelId) =>
            [...this.onScreen.values()].some((open) => open.groupId === groupId && (channelId === undefined || open.channelId === channelId))
        },
        this.supportsUncapped
      )
      this.session = session
    }
    return this.session
  }

  /**
   * One request. With a `guard` that refuses, nothing is written and it fails with `withdrawn`. Once written, it can't
   * be taken back.
   */
  async call<M extends GroupMethod>(
    method: M,
    params: GroupCalls[M][0],
    signal?: AbortSignal,
    requireChat = false,
    guard?: GroupSendGuard
  ): Promise<GroupCalls[M][1]> {
    if (this.disposed || signal?.aborted) throw failure()
    if (!validInput(method, params)) throw failure('invalid_params')
    const input = structuredClone(params)
    if (method === 'groups.channels.info' && 'shown' in input) {
      const { groupId, channelId } = input as GroupCalls['groups.channels.info'][0]
      delete input.shown
      if (signal) this.shows(signal, { groupId, channelId })
    }
    // A window opens its messages before anything else is asked about it.
    if (method === 'groups.open' && signal) {
      const { groupId, channelId } = input as GroupCalls['groups.open'][0]
      this.shows(signal, { groupId, channelId })
    }
    for (let wait = this.gate?.(); wait; wait = this.gate?.()) await this.opened(wait, signal)
    if (method === 'groups.send' && this.era && (!signal || this.listedIn.get(signal) !== this.era)) throw failure()
    const sendCheck =
      method === 'groups.send'
        ? () => {
            const { groupId, mentions } = input as GroupCalls['groups.send'][0]
            return groupMentionsFit(mentions.length, this.limitsFor(groupId), this.extraMentions)
              ? undefined
              : failure('invalid_params')
          }
        : undefined
    const refused = sendCheck?.()
    if (refused) throw refused
    let session: Session
    try {
      session = this.connect()
    } catch (error) {
      this.failedOnce(undefined, input, error)
      throw error
    }
    const inFlight = this.inFlight
    inFlight.active++
    const since = this.messages?.epoch ?? 0
    const allowEnrolledHandle =
      (method === 'groups.info' || method === 'groups.open') &&
      'groupId' in input &&
      typeof input.groupId === 'string' &&
      this.discoveredIds.has(input.groupId)
    const valid = (value: unknown): value is GroupCalls[M][1] =>
      validReply(method, input, value, allowEnrolledHandle)
    try {
      // A window that closes takes back what it asked: still waiting, it just leaves the queue (`Session.withdraw`).
      const result = await this.passing(session, method, input, requireChat, valid, guard, signal, sendCheck)
      // The server has it, whoever still waits for this answer.
      this.settle(method, result)
      if (this.disposed || signal?.aborted || this.session !== session) throw failure()
      if (method === 'groups.list' && result && typeof result === 'object' && 'groups' in result) {
        const page = result as GroupCalls['groups.list'][1]
        if (session.offersInvites && this.hostedInvites?.()) page.hostedInvites = true
        if (this.listFilter) page.groups = this.listFilter(page.groups)
        const groups = page.groups
        if (signal) this.listedIn.set(signal, this.era)
        if (!('cursor' in input)) this.listing = new Map()
        for (const group of groups) {
          if (group.discovered) this.discoveredIds.add(group.groupId)
          else this.discoveredIds.delete(group.groupId)
          if (group.unreachable && SILENT.has(group.unreachable)) this.silent.lost(group.groupId, true)
          if (!group.discovered && group.unreachable !== 'access_denied') this.listing?.set(group.groupId, group.myMemberId)
        }
        if (!page.next) this.memberIds = this.listing
        // Whoever asked has this list before the windows are told to ask again.
        queueMicrotask(() => {
          for (const { groupId, unreachable, discovered } of groups) if (!unreachable && !discovered) this.silent.answered(groupId, true)
        })
      }
      this.worked(input)
      if (method === 'groups.info' || method === 'groups.open') {
        const { groupId } = input as { groupId: string }
        queueMicrotask(() => this.silent.answered(groupId))
      }
      this.remember((messages) => messages.answered(method, input as GroupCalls[M][0], result, since))
      // Opening history advances the local read position.
      if (method === 'groups.send' || method === 'groups.open')
        this.changed(method === 'groups.send' ? 'send' : 'open')
      if (this.listRefused) {
        this.listRefused = false
        this.relist()
      }
      return result
    } catch (error) {
      if (method === 'groups.list' && error instanceof DomainRpcError && error.code === 'busy') this.listRefused = true
      if (error instanceof DomainRpcError && error.code === 'access_denied')
        this.remember((messages) => messages.refused(method, input))
      if (!signal?.aborted) this.failedOnce(this.session === session ? session : undefined, input, error)
      throw error
    } finally {
      inFlight.active--
    }
  }

  /** What a message to this Group may go past now: what its live watch, on this client, says. The client checks again. Also read by bot replies (`botAsks`). */
  limitsFor(groupId: string): GroupLimits | undefined {
    const watch = this.watches.get(groupId)
    return watch?.limits && watch.session === this.session && !watch.session.over && !watch.renewing ? watch.limits : undefined
  }

  /** Whether every enrolled device of this owner reads approval cards or personal-bot text past the old caps. Unknown while renewing or after restart. */
  uncappedFor(groupId: string): GroupUncapped | undefined {
    const watch = this.watches.get(groupId)
    return watch?.uncapped && watch.session === this.session && !watch.session.over && !watch.renewing ? watch.uncapped : undefined
  }

  /** Whether any live watch on the current client reports `uncapped.approvals: true` (for requests carrying only `approvalId`). */
  anyApprovalsUncapped(): boolean {
    for (const groupId of this.watches.keys()) if (this.uncappedFor(groupId)?.approvals) return true
    return false
  }

  /**
   * Watch one Group for a local window (`connection`). One client watch serves every window on that Group; it ends
   * only when the client ends it or stops, so a window that leaves is just dropped from it.
   */
  async watch(
    input: GroupWatchInput,
    connection: string,
    deliver: (event: GroupWatchEvent) => void,
    signal?: AbortSignal
  ): Promise<GroupWatchReply> {
    if (this.disposed || signal?.aborted) throw failure()
    if (!validWatchInput(input)) throw failure('invalid_params')
    for (let wait = this.gate?.(); wait; wait = this.gate?.()) await this.opened(wait, signal)
    const era = this.era
    if (!(await this.capabilities()).includes(GROUP_WATCH)) throw failure('unsupported')
    if (signal?.aborted || era !== this.era) throw failure()
    const session = this.connect()
    let watch = this.watches.get(input.groupId)
    while (watch?.leaving) {
      await watch.leaving
      if (signal?.aborted || this.disposed || era !== this.era) throw failure()
      watch = this.watches.get(input.groupId)
    }
    if (watch?.session !== session) watch = undefined
    if (!watch) {
      const cancel = new AbortController()
      const watchInput = structuredClone(input)
      const from = this.messages?.places(input.groupId) ?? {}
      const created: Watch = {
        session,
        input: watchInput,
        cancel,
        waiting: 0,
        channels: [],
        known: new Map(),
        windows: new Map(),
        ready: this.startWatch(session, watchInput, cancel.signal, (ack) => this.acked(created, ack, from), { places: from }).then(
          () => {
            // The windows hear that it is live first.
            queueMicrotask(() => {
              this.silent.answered(input.groupId)
              this.mayWorkNow(input.groupId)
            })
          },
          (error: unknown) => {
            if (this.watches.get(input.groupId) === created) {
              this.readers.invalidate(input.groupId)
              this.unwatched(input.groupId)
            }
            throw error
          }
        )
      }
      watch = created
      this.watches.set(input.groupId, watch)
    }
    watch.windows.set(connection, deliver)
    // Each waiting window holds the queued call; the last one to close cancels it.
    const held = watch
    held.waiting++
    let holding = true
    const leave = () => {
      if (!holding) return
      holding = false
      if (--held.waiting === 0) held.cancel.abort()
    }
    signal?.addEventListener('abort', leave, { once: true })
    try {
      await watch.ready
      // It was started for fewer channels, by a window or bot that knew fewer.
      if (this.lacks(watch, input.channelIds)) {
        this.widen(session, watch, input.channelIds)
        await watch.ready
      }
    } catch (error) {
      throw error instanceof DomainRpcError ? error : failure()
    } finally {
      holding = false
      signal?.removeEventListener('abort', leave)
    }
    if (signal?.aborted) throw failure()
    if (this.watches.get(input.groupId) !== watch || !watch.windows.has(connection)) throw failure()
    return {
      groupId: input.groupId,
      channels: structuredClone(watch.channels),
      ...(watch.revision ? { revision: watch.revision } : {}),
      ...(watch.limits ? { limits: { ...watch.limits } } : {}),
      ...(watch.uncapped ? { uncapped: { ...watch.uncapped } } : {})
    }
  }

  /** A change could not reach a window: every window of this profile reads its Groups again. */
  stale() {
    this.stopDrafts()
    this.delegationWakes.invalidate()
    this.readers.clear()
    this.changed('disconnect')
  }

  /** A discovery added or removed Groups: every window reads only its list again, and leaves an open Group alone. */
  relist() {
    this.changed('list')
    this.changes?.wake()
  }

  /** A window stopped showing this Group. */
  unwatch(groupId: string, connection: string) {
    const watch = this.watches.get(groupId)
    if (watch?.windows.delete(connection)) this.release(groupId, watch)
  }

  /** A window was hidden, or shows again. While hidden, no `groups.open` of it goes out: that marks messages as read. */
  setAway(connection: string, away: boolean) {
    if (away) this.away.add(connection)
    else this.away.delete(connection)
  }

  /** A window opens this channel, in place of the one before. */
  private shows(window: AbortSignal, channel: { groupId: string; channelId: string }) {
    if (!this.onScreen.has(window)) window.addEventListener('abort', () => this.onScreen.delete(window), { once: true })
    this.onScreen.set(window, channel)
  }

  /** Whether that window can be seen, as far as it said. Asked right before a request of it is written. */
  seen(connection: string): boolean {
    return !this.away.has(connection)
  }

  /** A window closed: it leaves every watch, and another window goes on with what it had not sent yet. */
  forget(connection: string) {
    if (this.unsent?.release(connection)) this.relist()
    this.files?.release(connection)
    this.away.delete(connection)
    for (const [groupId, watch] of [...this.watches]) if (watch.windows.delete(connection)) this.release(groupId, watch)
  }

  // Nobody shows this Group any more: free the client's slot when the client can (`groups.unwatch`). An older client
  // keeps the watch until it ends it, and a later window reuses it.
  private release(groupId: string, watch: Watch) {
    if (watch.windows.size || watch.leaving) return
    this.readers.invalidate(groupId)
    watch.leaving = new Promise<void>((resolve) => (watch.left = resolve))
    const finish = () => {
      if (this.watches.get(groupId) === watch) this.unwatched(groupId)
      this.told(watch)
      watch.left?.()
    }
    void watch.ready
      .then(() => watch.session.unwatch(groupId))
      .then(
        (unwatched) => {
          // Unwatched: its `ended` with `unwatched` follows and finishes it. The client held none: it is gone.
          if (unwatched) return
          if (unwatched === false) return finish()
          // Not offered: the watch stays as it was, for a window that comes back.
          watch.leaving = undefined
          watch.left?.()
        },
        () => finish()
      )
  }

  private deliver(watch: Watch, event: GroupWatchEvent) {
    for (const send of [...watch.windows.values()]) {
      try {
        send(structuredClone(event))
      } catch {
        // One window's failed delivery does not stop the others.
      }
    }
  }

  private readonly draftJobs = new Map<string, { groupId: string; stop: AbortController }>()
  private readonly draftQueues = new WeakMap<Session, Promise<void>>()

  private stopDrafts(groupId?: string) {
    for (const [id, job] of this.draftJobs) {
      if (groupId && job.groupId !== groupId) continue
      this.draftJobs.delete(id)
      job.stop.abort()
    }
  }

  private startDraft(session: Session, groupId: string, jobId: string) {
    const profile = this.personalProfile
    const open = profile?.drafts
    if (!open || this.draftJobs.has(jobId)) return
    const generation = this.linkGeneration?.()
    const stop = new AbortController()
    const job = { groupId, stop }
    this.draftJobs.set(jobId, job)
    const current = () => !stop.signal.aborted && !this.disposed && this.session === session && !session.over &&
      this.personalProfile === profile && generation === this.linkGeneration?.()
    // A restart can announce many jobs before hello returns. Keep them off
    // the serial reader and avoid exhausting the client's request slots.
    const previous = this.draftQueues.get(session) ?? Promise.resolve()
    const watch = this.watches.get(groupId)
    const task = previous.then(async () => {
      if (!current()) return
      // The native restart scan emits draft notices before the watch reply.
      // Wait off the reader and never use a replacement watch for this notice.
      if (watch && !watch.watchId) await watch.ready
      // How long it may be is not said yet. A draft found too long is over for good, so it does not start on a guess.
      const stopped = new Promise<void>((resolve) => stop.signal.addEventListener('abort', () => resolve(), { once: true }))
      for (let untold; current() && (untold = this.watches.get(groupId)?.untold); ) await Promise.race([untold, stopped])
      if (!current() || (watch && this.watches.get(groupId) !== watch)) return
      const offer = await this.permissionSession(groupId, stop.signal)
      if (!offer?.draftWorker || !offer.still() || !current()) return
      const owner = await this.liveOwner(groupId, offer, stop.signal, true)
      if (!owner) return
      const still = () => current() && offer.still()
      if (!still()) return
      await nativeDraft(groupId, jobId, open(), owner, still, async (op, input, guard) => {
        const reply = await session.call(op, input, true,
          (v): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) &&
            (op === draftOps[0] || !Object.keys(v).length), { still: () => still() && guard() })
        if (!still() || reply.events.length) throw failure()
        return reply.result
      }, () => this.uncappedFor(groupId)?.approvals === true)
    }).catch(() => {
      // No logs or retries of uncertain writes. Native retains unresolved jobs.
    }).finally(() => {
      if (this.draftJobs.get(jobId) === job) this.draftJobs.delete(jobId)
      stop.abort()
    })
    this.draftQueues.set(session, task)
  }

  private pushed(session: Session, value: Record<string, unknown>): boolean {
    if (value.ev === 'groups.approvals.draft.needed') {
      const { groupId, jobId } = value
      if (Object.keys(value).length !== 3 || typeof groupId !== 'string' || !HANDLE.test(groupId) ||
          typeof jobId !== 'string' || !ID.test(jobId)) return false
      if (this.session === session && !this.disposed) this.startDraft(session, groupId, jobId)
      return true
    }
    if (value.ev === 'groups.wake') {
      if (session !== this.session || this.disposed) return true
      const groupId = value.groupId
      if (typeof groupId !== 'string') return false
      const era = this.era
      const generation = this.linkGeneration?.()
      const current = () => this.era === era && this.session === session && !session.over &&
        !this.disposed && generation === this.linkGeneration?.()
      return this.delegationWakes.accept(value, async (wakeId, signal) => {
        const entry = this.calendars.get(groupId)
        const still = () => !signal.aborted && current() && (!entry ||
          (this.calendars.get(groupId) === entry && entry.still()))
        if (!still()) throw failure()
        for (let wait = this.gate?.(); wait; wait = this.gate?.()) await this.opened(wait, signal)
        if (!still()) throw failure()
        const reply = await this.workerCall(session, groupId, { still }, 'calendar',
          entry && (identity => entry.key === revisionFromValue(identity)),
          guard => session.call('groups.wake.take', { wakeId }, true,
            (v): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v), guard))
        if (!still() || reply.events.length) throw failure()
        return reply.result
      }, current)
    }
    if (session === this.session && typeof value.groupId === 'string' &&
        (value.reason === 'permissions' || value.reason === 'revision' || value.reason === 'ended')) {
      this.delegationWakes.invalidate(value.groupId)
      if (value.what !== 'approvals') this.stopDrafts(value.groupId)
      const watch = this.watches.get(value.groupId)
      if (watch?.session === session && (!value.watchId || value.watchId === watch.watchId))
        this.readers.invalidatePublication(value.groupId)
    }
    if (value.ev === 'groups.changed' && value.reason === 'permissions' &&
        (value.what === 'requests' || value.what === 'approvals')) {
      if (session !== this.session || session.over || this.disposed) return true
      const { groupId, watchId, what } = value
      if (typeof groupId !== 'string' || !ID.test(groupId)) return false
      if (what === 'approvals') {
        // A Group broadcast never establishes ownership. Only the profile stream can wake cards.
        if (watchId === undefined) this.readers.filteredChange(groupId, what)
      } else {
        const watch = this.watches.get(groupId)
        if (!watch || watch.session !== session || (watchId && watchId !== watch.watchId)) return true
        if (!watchId || !this.liveReaderWatch(watch)) this.readers.invalidate(groupId)
        else this.readers.filteredChange(groupId, what)
      }
      return true
    }
    if (value.ev === 'groups.changed' && value.reason === 'permissions' &&
        (value.what === 'rights' || value.what === 'roles')) {
      const { groupId, watchId } = value
      if (session !== this.session) return true
      if (typeof groupId !== 'string' || !ID.test(groupId)) return false
      const watch = this.watches.get(groupId)
      if (!watch || watch.session !== session || (watchId && watchId !== watch.watchId)) return true
      watch.permissionEpoch = Symbol()
      if (!watchId || !this.liveReaderWatch(watch)) this.readers.invalidate(groupId)
      else this.readers.permissionsChanged(groupId, value.what)
      return true
    }
    if (value.ev === 'groups.changed' && value.reason === 'permissions' && value.what === 'features') {
      const { groupId, watchId } = value
      if (session !== this.session) return true
      if (typeof groupId !== 'string' || !ID.test(groupId) ||
          (watchId !== undefined && (typeof watchId !== 'string' || !/^[1-9]\d{0,19}$/.test(watchId))) ||
          Object.keys(value).some(key => !['ev', 'reason', 'what', 'groupId', 'watchId'].includes(key)))
        return false
      const watch = this.watches.get(groupId)
      if (!watch || watch.session !== session || (watchId !== undefined && watchId !== watch.watchId)) return true
      watch.permissionEpoch = Symbol()
      if (!watchId || !this.liveReaderWatch(watch)) this.readers.invalidate(groupId)
      else this.readers.permissionsChanged(groupId, 'rights')
      return true
    }
    // Private changes never enter the ordinary Group broadcast, message cache or mention path.
    if (value.ev === 'groups.changed' && value.reason === 'permissions' && value.what === 'private') {
      if (session !== this.session) return true
      const { groupId, watchId, channelId } = value
      if (typeof groupId !== 'string' || !ID.test(groupId)) return false
      const watch = this.watches.get(groupId)
      if (!watch || watch.session !== session) return true
      if (watchId !== undefined && watchId !== watch.watchId) return true
      if (!this.liveReaderWatch(watch) || !watchId ||
          (channelId !== undefined && !watch.channels.some(channel => channel.channelId === channelId)))
        this.readers.invalidate(groupId)
      else this.readers.pushed(groupId, value)
      return true
    }
    const parsed = watchEvent(value)
    if (!parsed) return false
    if (parsed === 'ignore') {
      // Not for any window (a hosted pass step, or one this app does not know). Noted once, without its payload.
      if (!this.ignoredEvents) {
        this.ignoredEvents = true
        console.debug('[groups] ignoring client events MMS does not use')
      }
      return true
    }
    const { event: pushed, watchId } = parsed
    const watch = this.watches.get(pushed.groupId)
    if (!watch || watch.session !== session) return true
    // mousse-spaces#152 (docs/groups-wire-caps.md): its server takes more, or less, from now on. The windows show it; sends check it.
    if (pushed.reason === 'capabilities') {
      if (watchId && watch.watchId && watchId !== watch.watchId) return true
      const limits = session.heard(pushed.limits)
      if (JSON.stringify(watch.limits ?? null) === JSON.stringify(limits ?? null)) return true
      watch.limits = limits
      this.deliver(watch, { groupId: pushed.groupId, reason: 'limits', ...(limits ? { limits } : {}) })
      return true
    }
    // mousse-spaces#251: owner-device uncapped gates changed on this Group's watch.
    if (pushed.reason === 'uncapped') {
      if (watchId && watch.watchId && watchId !== watch.watchId) return true
      const uncapped = session.heardUncapped(pushed.uncapped)
      const same = JSON.stringify(watch.uncapped ?? null) === JSON.stringify(uncapped ?? null)
      watch.uncapped = uncapped
      this.told(watch)
      if (same) return true
      this.deliver(watch, { groupId: pushed.groupId, reason: 'uncapped', ...(uncapped ? { uncapped } : {}) })
      return true
    }
    // The replaced watch ended, as asked, or by itself just before: the one that follows it says how the Group stands.
    if (pushed.reason === 'ended' && watch.replacing && watchId === watch.replacing.watchId) return true
    const newest = watch.channels.find((c) => 'channelId' in pushed && c.channelId === pushed.channelId)?.head
    const event: GroupWatchEvent =
      pushed.reason === 'messages' ? { ...pushed, known: watch.known.get(pushed.channelId) ?? newest ?? '0' } : pushed
    // Another watch of this Group (an old one ending): not this one's.
    if (watchId && watch.watchId && watchId !== watch.watchId) return true
    if (event.reason === 'revision' || event.reason === 'ended') this.readers.invalidate(event.groupId)
    if (event.reason === 'ended' && event.error === 'access_denied') this.remember((messages) => messages.forget(event.groupId))
    if (ofMessages(event)) {
      if (!watch.channels.some((c) => c.channelId === event.channelId)) return true
      // What is kept has it before anybody hears of it.
      this.remember((messages) => messages.heard(event))
    }
    this.saw(watch, event)
    // The client sends nothing after `ended` for that watch, and its slot is free at once.
    if (event.reason === 'ended') {
      if (
        PASS_END_CODES.has(event.error) &&
        this.broker &&
        watch.windows.size &&
        !watch.leaving &&
        !watch.renewing &&
        (watch.passRenewals ?? 0) < 1
      ) {
        this.renewWatch(session, watch, event)
        return true
      }
      this.unwatched(event.groupId)
      this.told(watch)
      watch.left?.()
    }
    // New channels are covered first, so a window told of them misses nothing in them.
    if (event.reason === 'revision' && event.channelsAdded?.length && !watch.leaving)
      this.widen(session, watch, event.channelsAdded, event)
    else this.deliver(watch, event)
    return true
  }

  /** Notes how far the watch has come. */
  private saw(watch: Watch, event: GroupWatchEvent) {
    if (ofMessages(event)) {
      const channel = watch.channels.find((c) => c.channelId === event.channelId)!
      channel.place = event.place
      if (event.reason === 'reset') channel.floor = event.floor
      if (event.reason === 'read' && event.parentId === undefined) channel.maxRead = event.maxRead
      if (event.reason !== 'messages') return
      for (const { sequence } of event.messages) if (BigInt(sequence) > BigInt(channel.head)) channel.head = sequence
      if (event.more) watch.known.set(event.channelId, event.known)
      else watch.known.delete(event.channelId)
    } else if (event.reason === 'revision') {
      watch.permissionEpoch = Symbol()
      watch.revision = event.revision
      const gone = event.channelsRemoved
      if (!gone?.length) return
      watch.channels = watch.channels.filter((c) => !gone.includes(c.channelId))
      watch.input.channelIds = watch.input.channelIds.filter((id) => !gone.includes(id))
    }
  }

  /** `from`: the places it was asked to go on from. Only what came since moves them, never this answer. */
  private acked(watch: Watch, ack: WatchAck, from: Record<string, string>) {
    this.remember((messages) => messages.began(watch.input.groupId, ack.channels, from))
    watch.permissionEpoch = Symbol()
    if (watch.watchId && watch.watchId !== ack.watchId) this.readers.invalidatePublication(watch.input.groupId)
    if (watch.revision !== undefined && watch.revision !== ack.revision) this.readers.invalidate(watch.input.groupId)
    watch.known.clear()
    watch.channels = ack.channels.map(({ reset, ...channel }) => {
      if (reset || from[channel.channelId] === undefined) return channel
      // What came while nobody watched is on its way, and new to this watch if it saw the channel before.
      const head = watch.channels.find((c) => c.channelId === channel.channelId)?.head ?? channel.head
      return { ...channel, place: from[channel.channelId], head }
    })
    watch.revision = ack.revision
    watch.limits = ack.limits
    this.told(watch)
    // Not said yet: what the watch before it said stays until then.
    if (ack.uncappedFollows) watch.untold = new Promise((resolve) => (watch.tell = resolve))
    else watch.uncapped = ack.uncapped
    watch.watchId = ack.watchId
  }

  /** The client said `uncapped` on this watch, or no longer will. */
  private told(watch: Watch) {
    watch.untold = undefined
    watch.tell?.()
  }

  /** Whether a running watch lacks some of these channels and can take them. */
  private lacks(watch: Watch, channelIds: string[]): boolean {
    return (
      !watch.leaving &&
      this.watches.get(watch.input.groupId) === watch &&
      !channelIds.every((id) => watch.input.channelIds.includes(id))
    )
  }

  /** Replaces the client's watch with one that covers more channels and goes on where it stopped, then says `event`. */
  private widen(session: Session, watch: Watch, more: string[], event?: GroupWatchEvent) {
    const { groupId } = watch.input
    const before = watch.ready.catch(() => undefined)
    watch.input.channelIds = [...new Set([...watch.input.channelIds, ...more])]
    this.rewatch(session, watch, 'unavailable', async () => {
      await before
      if (this.watches.get(groupId) !== watch || watch.leaving) return
      watch.replacing = { watchId: watch.watchId }
      await session.unwatch(groupId)
    }, event)
  }

  private async startWatch(
    session: Session,
    input: GroupWatchInput,
    signal: AbortSignal,
    install: (ack: WatchAck) => void,
    from?: WatchFrom
  ) {
    for (let attempt = 0; ; attempt++) {
      try {
        const events = await session.watch(structuredClone(input), install, signal, from)
        if (events.length && this.broker) void this.broker(events).catch(() => undefined)
        return
      } catch (error) {
        if (
          error instanceof Refused &&
          PASS_END_CODES.has(error.code) &&
          attempt === 0 &&
          error.events.length &&
          this.broker
        ) {
          try {
            await this.broker(error.events)
          } catch {
            throw failure(error.code)
          }
          if (signal.aborted || this.disposed || this.session !== session) throw failure()
          continue
        }
        throw error instanceof Refused ? failure(error.code) : error
      }
    }
  }

  private handlePassNeeded(session: Session, event: PassNeeded) {
    const broker = this.broker
    if (!broker || this.disposed || this.session !== session) return
    let entry = this.passQueues.get(session)
    if (!entry) {
      entry = { chain: Promise.resolve(), pending: 0 }
      this.passQueues.set(session, entry)
    }
    entry.pending++
    const run = async () => {
      try {
        if (!this.disposed && this.session === session && this.broker === broker) await broker([event])
      } catch {
        // Keep the client and other watches running; a failed renewal surfaces if the watch ends.
      } finally {
        entry!.pending--
        if (entry!.pending === 0 && this.passQueues.get(session)?.chain === next) this.passQueues.delete(session)
      }
    }
    const next = entry.chain.then(run)
    entry.chain = next
  }

  private renewWatch(
    session: Session,
    watch: Watch,
    event: Extract<GroupWatchEvent, { reason: 'ended' }>
  ) {
    watch.passRenewals = (watch.passRenewals ?? 0) + 1
    this.rewatch(session, watch, event.error, async () => {
      await this.passQueues.get(session)?.chain.catch(() => undefined)
    })
  }

  /**
   * Starts the client's watch again after `first`, from where it stopped, and tells the windows what came meanwhile.
   * When that fails the watch ends, with `endCode` unless the failure has a pass code of its own.
   */
  private rewatch(session: Session, watch: Watch, endCode: string, first: () => Promise<void>, then?: GroupWatchEvent) {
    const { groupId } = watch.input
    watch.renewing = true
    this.readers.invalidate(groupId)
    watch.ready = (async () => {
      try {
        await first()
        // Again, as the one before it may just have ended.
        watch.renewing = true
        if (
          this.disposed ||
          this.session !== session ||
          this.watches.get(groupId) !== watch ||
          !watch.windows.size ||
          watch.leaving
        )
          return
        const was = watch.channels
        const wasRevision = watch.revision
        const places = Object.fromEntries(was.map((c) => [c.channelId, c.place]))
        const wasLimits = JSON.stringify(watch.limits ?? null)
        const wasUncapped = JSON.stringify(watch.uncapped ?? null)
        await this.startWatch(session, watch.input, watch.cancel.signal, (ack) => {
          if (this.disposed || this.session !== session || this.watches.get(groupId) !== watch) return
          this.acked(watch, ack, places)
          watch.passRenewals = 0
          // Every window of the Group hears which channels are covered now, and what its server takes: one moved back to
          // an older version takes only the old limits again.
          if (watch.channels.some((c) => c.place !== places[c.channelId] || c.floor !== was.find((one) => one.channelId === c.channelId)?.floor))
            this.deliver(watch, { groupId, reason: 'coverage', channels: structuredClone(watch.channels) })
          if (wasLimits !== JSON.stringify(ack.limits ?? null))
            this.deliver(watch, { groupId, reason: 'limits', ...(ack.limits ? { limits: ack.limits } : {}) })
          if (wasUncapped !== JSON.stringify(watch.uncapped ?? null))
            this.deliver(watch, { groupId, reason: 'uncapped', ...(watch.uncapped ? { uncapped: watch.uncapped } : {}) })
          if (then) this.deliver(watch, then)
          else if (ack.revision && ack.revision !== wasRevision)
            this.deliver(watch, { groupId, reason: 'revision', revision: ack.revision })
        }, { places, revision: wasRevision })
      } catch (error) {
        if (this.watches.get(groupId) !== watch) return
        this.readers.invalidate(groupId)
        this.unwatched(groupId)
        this.told(watch)
        watch.left?.()
        if (watch.windows.size && !watch.leaving) {
          const own = error instanceof DomainRpcError && (PASS_END_CODES.has(error.code) || LOST.has(error.code))
          this.deliver(watch, { groupId, reason: 'ended', error: own ? error.code : endCode })
        }
      } finally {
        watch.renewing = false
        watch.replacing = undefined
      }
    })()
  }

  private unwatched(groupId: string) {
    this.watches.delete(groupId)
    this.remember((messages) => messages.ended(groupId))
  }

  private ended(session: Session) {
    // A client that starts again knows no upload by its ID. They are begun again, from what the server still has.
    if (this.session === session) this.uploads.clear()
    if (this.session === session) this.stopDrafts()
    if (this.session === session) this.delegationWakes.invalidate()
    if (this.session === session) this.readers.clear()
    this.passQueues.delete(session)
    for (const [groupId, watch] of [...this.watches]) {
      if (watch.session !== session) continue
      this.unwatched(groupId)
      this.told(watch)
      watch.left?.()
      this.deliver(watch, { groupId, reason: 'ended', error: 'unavailable' })
    }
  }

  /** The methods this profile's client advertised. Starts the client when needed. */
  async capabilities(signal?: AbortSignal): Promise<GroupCapability[]> {
    if (this.disposed || signal?.aborted) throw failure()
    let caps: GroupCapability[]
    try {
      caps = await this.connect().capabilities()
    } catch (error) {
      // Whoever asked hears when the client runs.
      this.failedOnce(undefined, undefined, error)
      throw error
    }
    // Invitations need an address others can reach: the client refuses them for a loopback-only server.
    return groupServerLocalOnly(this.home) && !this.hostedInvites?.()
      ? caps.filter((cap) => cap !== 'groups.invite')
      : caps
  }

  /**
   * Runs one request and answers its pass events. A `pass_required` refusal is retried once after a pass was
   * supplied; events beside a result (an early renewal) are answered after it,
   * without delaying the caller. A list goes on without the Group it can have no pass for: the client is asked for the
   * same page again and told why.
   */
  private async passing<T>(
    session: Session,
    op: GroupMethod | ManagedOp | PrivateOp | 'groups.audience',
    input: unknown,
    requireChat: boolean,
    valid: (value: unknown) => value is T,
    guard?: GroupSendGuard,
    signal?: AbortSignal,
    beforeWrite?: () => DomainRpcError | undefined
  ): Promise<T> {
    let renewed = false
    // Even a device with one private server may be adding a device that knows several.
    const deviceList = op === 'groups.devices' && (input as { action: string }).action === 'list'
    let sent = deviceList ? { ...(input as object), includeServer: true } : input
    for (;;) {
      try {
        const { result, events } = await session.call(op, sent, requireChat, valid, guard, signal, beforeWrite)
        if (events.length && this.broker) void this.broker(events).catch(() => undefined)
        return result
      } catch (error) {
        if (!(error instanceof Refused)) throw error
        const refusal = failure(error.code)
        if (this.session === session && (!op.startsWith('groups.private.') || !guard || !withdrawn(guard)) &&
            input && typeof input === 'object' && 'groupId' in input &&
            typeof input.groupId === 'string' && ['access_denied', 'stale_revision', 'readers_changed', 'owner_changed', 'reset_required', 'trust_failed'].includes(error.code))
          this.readers.invalidate(input.groupId, refusal)
        // Older clients reject the extra field. Only repeat this read, never drop the server from an add.
        if (deviceList && sent !== input && error.code === 'invalid_request') {
          sent = input
          continue
        }
        const [event] = error.events
        const without = (code?: string) => {
          if (op !== 'groups.list' || error.code !== 'pass_required' || !event?.groupId || sent !== input) return false
          const known = typeof code === 'string' && /^[a-z0-9_]{1,40}$/.test(code)
          sent = { ...(input as object), unreachable: { groupId: event.groupId, code: known ? code : 'unavailable' } }
          return true
        }
        if (error.code === 'pass_required' && !renewed && error.events.length && this.broker) {
          renewed = true
          try {
            await this.broker(error.events)
          } catch (refusal) {
            const { code: refusalCode, everyGroup } = (refusal ?? {}) as { code?: string; everyGroup?: boolean }
            if (!everyGroup && refusalCode !== 'stale_generation' && without(refusalCode)) continue
            if (refusalCode && TERMINAL_DENIAL_CODES.has(refusalCode)) {
              if (this.session === session && event?.groupId) this.readers.invalidate(event.groupId)
              throw failure('access_denied')
            }
            if (refusalCode === 'stale_generation') throw failure('stale_generation')
            throw failure('pass_required')
          }
          continue
        }
        // The node refuses the pass it was just given.
        if (renewed && without('access_denied')) continue
        if (error.code === 'busy') console.warn('[groups] server busy', { op })
        // Only the fixed code leaves this process; events stay here.
        throw refusal
      }
    }
  }

  /** The messages written here that no server confirmed yet, and the changes of messages that wait for the server. */
  unsent?: UnsentMessages
  changes?: MessageChanges

  /** Asks the server for a change that is kept here. */
  change(change: GroupChangeRequest, still: () => boolean): Promise<GroupChangeResult> {
    return this.call(`groups.messages.${change.kind}`, change.input, undefined, true, { still })
  }

  /**
   * Sends a message this window has (`UnsentMessages.list`), exactly as it was saved. The window listed the Groups
   * itself before, for this account and since Mousse started: access and enrollment can have changed since it was written.
   */
  async sendUnsent(id: string, window: string, signal?: AbortSignal): Promise<GroupSendReceipt> {
    const { unsent } = this
    if (this.disposed || !unsent) throw failure()
    const input = unsent.request(id, window)
    if (!signal || this.listedIn.get(signal) !== this.era) throw failure()
    const { files, ...message } = input
    // Not uploaded in this run, or not all of them: the window has that done first (`uploadUnsent`).
    const uploads = files && this.uploads.get(id)
    if (files && !(uploads?.length === files.length && uploads.every((upload) => upload.done))) throw failure()
    try {
      return await this.call('groups.send', uploads ? { ...message, files: uploads.map((upload) => upload.uploadId) } : message, signal, true, { still: () => unsent.still(id, window) })
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      // The server has these uploads no more, or not whole: sent again, the message brings its files again.
      if (files && (code === 'gone' || code === 'invalid_request')) this.uploads.delete(id)
      unsent.answered(id, code)
      throw error
    }
  }

  /** The files of messages not sent yet, sealed on this computer. */
  files?: StagedFiles
  /** The pictures of the people in these Groups. */
  pictures?: GroupPictures
  /** How far the files of each message kept here are uploaded. The server can have more, and says so. */
  private readonly uploads = new Map<string, { uploadId: string; offset: number; done: boolean }[]>()
  private readonly uploading = new Map<string, Promise<GroupFileCalls['groups.files.upload'][1]>>()

  /**
   * Whether the Group takes files: this client can, and it says that the Group's server does. Nothing is offered on a
   * guess, as an older server would lose them.
   */
  async offersFiles(groupId: string, signal?: AbortSignal): Promise<boolean> {
    if (this.disposed || signal?.aborted || !this.files) throw failure()
    const caps: readonly string[] = await this.connect().listed()
    if (!caps.includes('groups.features') || !caps.includes('groups.send.recoverable') || !GROUP_FILE_OPS.every((op) => caps.includes(op))) return false
    const { methods: offered, groupId: of = groupId } = await this.managed('groups.features', { groupId })
    return of === groupId && Array.isArray(offered) && GROUP_FILE_OPS.every((op) => offered.includes(op))
  }

  /**
   * Uploads the files of a message this window has, for a few seconds: the window asks again until all are there, so no
   * request lasts as long as a large file does, and other requests go between the pieces. Nothing of it can be read by
   * anyone before the message is sent. Asked twice at once, it is done once.
   */
  uploadUnsent(id: string, window: string, signal?: AbortSignal): Promise<GroupFileCalls['groups.files.upload'][1]> {
    const running = this.uploading.get(id)
    if (running) return running
    const work = this.uploadSome(id, window, signal).finally(() => this.uploading.delete(id))
    this.uploading.set(id, work)
    return work
  }

  private async uploadSome(id: string, window: string, signal?: AbortSignal): Promise<GroupFileCalls['groups.files.upload'][1]> {
    const { unsent, files } = this
    if (this.disposed || !unsent || !files) throw failure()
    const input = unsent.request(id, window)
    if (!signal || this.listedIn.get(signal) !== this.era) throw failure()
    const wanted = input.files ?? []
    const { groupId, channelId } = input
    const uploads = this.uploads.get(id) ?? []
    this.uploads.set(id, uploads)
    const until = Date.now() + UPLOAD_MS
    const guard: GroupSendGuard = { still: () => !signal.aborted && unsent.still(id, window) }
    const progress = (done: boolean) => ({
      sent: String(uploads.reduce((sum, upload) => sum + upload.offset, 0)),
      size: String(wanted.reduce((sum, file) => sum + Number(file.size), 0)),
      done
    })
    try {
      for (const [n, file] of wanted.entries()) {
        if (uploads[n]?.done) continue
        const { name, type, size } = file
        if (!uploads[n]) {
          const sha256 = files.hashOf(file, input)
          const start: unknown = await this.managed('groups.files.begin', { groupId, channelId, name, type, size, sha256 }, guard)
          if (!validUploadStart(start, size)) throw failure()
          uploads[n] = { uploadId: start.uploadId, offset: Number(start.offset), done: start.offset === size }
        }
        const upload = uploads[n]!
        while (!upload.done) {
          if (Date.now() >= until) return progress(false)
          const { data } = await files.read(file, input, upload.offset)
          const end = upload.offset + data.length
          const part: unknown = await this.managed('groups.files.part', { uploadId: upload.uploadId, offset: String(upload.offset), data: data.toString('base64') }, guard)
          if (!validUploadPart(part, upload.uploadId, end, size)) throw failure()
          upload.offset = end
          upload.done = end === Number(size)
        }
      }
      return progress(true)
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      // It is begun again, from what the server still has of it.
      this.uploads.delete(id)
      if (code === 'gone') throw failure()
      // The message itself was not sent in this, so nothing says that it may have arrived.
      if (!GROUP_SEND_PASSING.has(code)) unsent.answered(id, code)
      throw error
    }
  }

  /** Bytes of a file of a message. The server checks each time that this member still reads the channel. */
  async readFile(input: GroupFileCalls['groups.files.read'][0], guard: GroupSendGuard): Promise<GroupFileCalls['groups.files.read'][1]> {
    const read: unknown = await this.managed('groups.files.read', { ...input }, guard)
    if (!validFileBytes(read, input.offset)) throw failure()
    return read
  }

  /** A receipt, or a message the client matched to its send, ends the wait of the message kept here. Nothing else does. */
  private settle(method: GroupMethod, result: unknown) {
    if (method === 'groups.send') {
      const { groupId, channelId, clientMessageId } = result as GroupReceipt
      this.unsent?.confirmed(groupId, channelId, clientMessageId)
      this.uploads.delete(clientMessageId)
    } else if (method === 'groups.open' || method === 'groups.history') {
      const { groupId, channelId, messages } = result as GroupMessagePage
      for (const { clientMessageId } of messages) if (clientMessageId) this.unsent?.confirmed(groupId, channelId, clientMessageId)
    }
  }

  private messages?: GroupMessageCache
  /** Where the messages windows read are kept for the next open. Without it nothing is kept. */
  setMessageCache(cache: GroupMessageCache) {
    this.messages = cache
  }

  /** A fault in what is kept never fails the Group's own request: all of it is deleted, and nothing more is kept until Mousse restarts. */
  private remember(tell: (messages: GroupMessageCache) => void) {
    if (!this.messages) return
    try {
      tell(this.messages)
    } catch (error) {
      const faulty = this.messages
      this.messages = undefined
      console.warn('[groups] stopped keeping messages', { code: (error as { code?: string }).code ?? (error as Error).name })
      faulty.wipe()
    }
  }

  /** The kept messages of a channel, at once: the client is not asked, and nothing is marked read. */
  cached(input: GroupCachedInput): GroupCachedReply {
    if (this.disposed) throw failure()
    if (!validCachedInput(input)) throw failure('invalid_params')
    return { page: this.messages?.read(input.groupId, input.channelId) ?? null }
  }

  /**
   * Something changed that can make a failed request work: the client runs again, a live connection to `groupId` was
   * made, or Plus answered. The windows and bots then ask once more. Only `silent` asks on a timer.
   */
  mayWorkNow(groupId?: string) {
    if (this.disposed || !this.failedFor.size) return
    if (groupId !== undefined && !this.failedFor.has(groupId) && !this.failedFor.has('')) return
    this.failedFor.clear()
    this.relist()
  }

  /**
   * Whoever does more than one request waits for that Group after `error`, and goes on at the next word (`mayWorkNow`). Not every
   * request keeps its own failure, and one that is kept already changes nothing here.
   */
  waitsFor(groupId: string | undefined, error: unknown) {
    this.failedOnce(this.session, { groupId }, error)
  }

  private failedOnce(session: Session | undefined, input: unknown, error: unknown) {
    const code = error instanceof DomainRpcError ? error.code : session ? '' : 'unavailable'
    if (this.disposed || !CAN_PASS.has(code)) return
    const groupId = (input as { groupId?: unknown } | null)?.groupId
    const of = typeof groupId === 'string' ? groupId : ''
    this.failedFor.add(of)
    if (!session || session.over) this.revive()
    else if (OF_SERVER.has(code) && of) this.remake(session, of)
  }

  private worked(input: unknown) {
    this.reviveWait = REVIVE_FIRST_MS
    const groupId = (input as { groupId?: unknown } | null)?.groupId
    if (typeof groupId === 'string') this.remade.delete(groupId)
  }

  /** The client ended or did not start: starts it again after growing waits, for what failed meanwhile. */
  private revive() {
    if (this.reviving || this.disposed) return
    this.reviving = setTimeout(() => {
      this.reviving = undefined
      if (!this.failedFor.size) return
      this.capabilities().then(
        () => this.mayWorkNow(),
        () => this.revive()
      )
    }, this.reviveWait)
    this.reviving.unref?.()
    this.reviveWait = Math.min(this.reviveWait * 2, REVIVE_LONGEST_MS)
  }

  /**
   * A request failed although the Group's live connection seems to work. It is made again, once until a request works:
   * when that succeeds the way to the server is good, and when it does not the watch ends and is tried like any lost one.
   */
  private remake(session: Session, groupId: string) {
    const watch = this.watches.get(groupId)
    if (!watch || watch.session !== session || watch.renewing || watch.leaving || !watch.windows.size || this.remade.has(groupId)) return
    this.remade.add(groupId)
    this.widen(session, watch, [])
    void watch.ready.then(() => {
      if (this.watches.get(groupId) === watch) this.mayWorkNow(groupId)
    })
  }

  /** Every operation the client listed, for MMS's own hosted Group work. Empty when it cannot start. */
  async listed(): Promise<string[]> {
    if (this.disposed) return []
    try {
      return await this.connect().listed()
    } catch {
      return []
    }
  }

  /**
   * Whether the client has this operation and the server of that Group answers for it now. Both can be another version by the
   * next time, so it is asked each time. Without a Group there is no server that could say yes. Rejects while it can't be told;
   * `waits`: whoever asks goes on with it, so that is kept as any failed request is, and they hear when it may work (`mayWorkNow`).
   */
  async offersIn(groupId: string | undefined, op: string, waits = false): Promise<boolean> {
    if (this.disposed) throw failure()
    let session: Session | undefined
    try {
      const asked = this.connect()
      const caps = await asked.listed()
      session = asked
      if (!caps.includes(op) || !caps.includes('groups.features') || groupId === undefined) return false
      const { methods, groupId: of = groupId } = await this.managed('groups.features', { groupId })
      return of === groupId && Array.isArray(methods) && methods.includes(op)
    } catch (error) {
      if (waits) this.failedOnce(session && this.session === session ? session : undefined, { groupId }, error)
      throw error
    }
  }

  /** Internal operations for hosting and bot identities. Their inputs and results never reach a window. */
  async managed(op: ManagedOp, input: Record<string, unknown>, guard?: GroupSendGuard): Promise<Record<string, unknown>> {
    return this.clientRequest(op, input, guard)
  }

  subscribePrivate(tell: (event: GroupPermissionEvent) => void): () => void {
    const readers = this.readers.subscribe(tell)
    const reviews = this.phoneReviews.subscribe(tell)
    return () => { readers(); reviews() }
  }

  private liveReaderWatch(watch: Watch): boolean {
    return !!watch.watchId && watch.revision !== undefined && watch.windows.size > 0 &&
      !watch.leaving && !watch.renewing && !watch.replacing
  }

  /** Wait until this exact watch is live again, bounded by `deadlineMs` and `signal`. */
  async watchReady(groupId: string, watch: object, signal?: AbortSignal, deadlineMs = 10_000): Promise<boolean> {
    if (this.disposed || signal?.aborted || deadlineMs <= 0) return false
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), deadlineMs)
    const stop = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal
    const wait = (work: Promise<unknown>) => new Promise<void>(resolve => {
      const done = () => { stop.removeEventListener('abort', done); resolve() }
      if (stop.aborted) return resolve()
      stop.addEventListener('abort', done, { once: true })
      work.then(done, done)
    })
    try {
      while (!this.disposed && !stop.aborted) {
        const current = this.watches.get(groupId)
        if (!current || current !== watch || current.session !== this.session || current.leaving) return false
        if (this.liveReaderWatch(current)) return true
        if (!current.renewing && !current.replacing) return false
        const ready = current.ready
        await wait(ready)
        if (current.ready === ready && !current.renewing && !current.replacing && !this.liveReaderWatch(current)) return false
      }
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  /** Active watch object for this Group, for verifying watch identity across a renewal. */
  activeWatch(groupId: string): object | undefined {
    const watch = this.watches.get(groupId)
    if (this.disposed || !watch || watch.session !== this.session || watch.leaving) return undefined
    return watch
  }

  /** True while `watch` is still this Group's watch on the active session and renewing or replacing. */
  isWatchRenewing(groupId: string, watch: object): boolean {
    const current = this.watches.get(groupId)
    return !this.disposed && !!current && current === watch && current.session === this.session &&
      !current.leaving && Boolean(current.renewing || current.replacing)
  }

  /** Bind the authenticated owner stream independently of calendar availability.
   * A replacement must also revoke calls holding the previous port. */
  async bindPersonalOwner(port: PersonalManagementPort) {
    const { groupId, profileId, lifetime, memberId, stay } = port
    if (profileId !== this.profileId || this.disposed || lifetime.aborted) return
    const previous = this.personalOwners.get(groupId)
    const reader = await this.privateSession(groupId, lifetime)
    if (!reader || reader.lifetime.aborted || this.personalOwners.get(groupId) !== previous ||
        port.profileId !== profileId || port.groupId !== groupId || port.memberId !== memberId ||
        port.stay !== stay || port.lifetime !== lifetime) return
    this.personalOwners.get(groupId)?.close()
    const stop = new AbortController()
    const close = () => {
      reader.lifetime.removeEventListener('abort', close)
      if (this.personalOwners.get(groupId)?.close === close) this.personalOwners.delete(groupId)
      stop.abort()
    }
    const bound: PersonalManagementPort = {
      get groupId() { return port.groupId },
      get profileId() { return port.profileId },
      get memberId() { return port.memberId },
      get stay() { return port.stay === stay && port.memberId === memberId && port.lifetime === lifetime ? stay : '' },
      get methods() { return port.methods },
      lifetime: stop.signal, chat: port.chat, stream: port.stream,
      classify: port.classify.bind(port), read: port.read.bind(port), save: port.save.bind(port)
    }
    this.personalOwners.set(groupId, { port: bound, close })
    reader.lifetime.addEventListener('abort', close, { once: true })
    if (reader.lifetime.aborted) close()
    return close
  }

  personalOwner(groupId: string) {
    return this.personalOwners.get(groupId)?.port
  }

  /** Installed only by the local owner service. A Group offer cannot supply
   * providers, credentials or the authority to start an interactive login. */
  bindCalendarOwner(scope: CalendarSettingsScope, key = '') {
    const { groupId, profileId, ownerId, isolatedProfileId, lifetime } = scope
    const watch = this.watches.get(groupId)
    if (profileId !== this.profileId || !watch || !this.liveReaderWatch(watch)) return
    const { session, watchId, revision, permissionEpoch } = watch
    const generation = this.linkGeneration?.()
    const still = () => !this.disposed && !lifetime.aborted && session === this.session &&
      !session.over && generation === this.linkGeneration?.() && watch === this.watches.get(groupId) &&
      this.liveReaderWatch(watch) && watch.watchId === watchId && watch.revision === revision &&
      watch.permissionEpoch === permissionEpoch && scope.ownerId === ownerId &&
      scope.groupId === groupId && scope.profileId === profileId && scope.isolatedProfileId === isolatedProfileId &&
      scope.lifetime === lifetime && scope.active(profileId, groupId, isolatedProfileId)
    this.calendars.get(groupId)?.close()
    if (!still()) return
    const settings = calendarSettings({
      ...scope,
      active: (profile, group, isolated) => profile === profileId && group === groupId &&
        isolated === isolatedProfileId && still(),
      revoke: installation => {
        this.delegationWakes.invalidate(groupId)
        scope.revoke(installation)
      }
    })
    if (!settings) return
    const close = () => {
      lifetime.removeEventListener('abort', close)
      if (this.calendars.get(groupId)?.settings !== settings) return
      this.calendars.delete(groupId)
      this.delegationWakes.invalidate(groupId)
      settings.close()
    }
    this.calendars.set(groupId, { settings, still, close, scope, key })
    lifetime.addEventListener('abort', close, { once: true })
    if (!still()) {
      close()
      return
    }
    return { signIn: settings.signIn, close }
  }

  calendarOwner(groupId: string) {
    const entry = this.calendars.get(groupId)
    if (!entry) return
    if (entry.still()) return entry.settings.handlers
    entry.close()
  }

  // Only pass_required proves the native worker stopped before writing. These
  // operations open one enrolled member session, never a join or bot session.
  private async workerCall<T>(session: Session, groupId: string, guard: GroupSendGuard,
    scope: 'calendar' | 'publication' | 'features',
    matches: ((identity: CalendarIdentity) => boolean) | undefined, send: (guard: GroupSendGuard) => Promise<T>): Promise<T> {
    const broker = this.broker
    const generation = this.linkGeneration
    const before = generation?.()
    const current = () => broker === this.broker && generation === this.linkGeneration &&
      before === generation?.() && !withdrawn(guard)
    try {
      return await send(guard)
    } catch (error) {
      if (!(error instanceof Refused) || error.code !== 'pass_required' || error.events.length !== 1 ||
          !broker || !matches || before === undefined || !current()) throw error
      const [event] = error.events
      if (event.purpose !== 'open' || event.groupId !== groupId || !event.spaceId ||
          event.creationOpId || event.joinOpId) throw error
      try {
        await broker(error.events)
        if (!current()) throw failure()
        // Proof reads cannot themselves renew or carry an unrelated pass event.
        const read = async (op: 'groups.features' | 'groups.owner.session') => {
          const reply = await session.call(op, { groupId }, true,
            (v): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v),
            { still: current })
          if (!current() || reply.events.length) throw failure()
          return reply.result
        }
        if (scope !== 'features') {
          const offer = await read('groups.features')
          const methods = offer.methods
          if (offer.private !== true || (offer.groupId !== undefined && offer.groupId !== groupId) ||
              offer.partial !== undefined || offer.next !== undefined || !Array.isArray(methods) ||
              !methods.every(key => typeof key === 'string') || new Set(methods).size !== methods.length ||
              !privateCapabilities(methods)) throw failure()
          if (scope === 'publication') {
            if (!publicationCapabilities(methods)) throw failure()
          } else if (offer.ownerTools !== true || !['groups.owner.tools.observe', 'groups.rights.read',
            ...admissionOps.filter(op => op !== 'groups.owner.session'), 'groups.wake.take',
            ...calendarOperations].every(op => methods.includes(op))) throw failure()
        }
        const row = await read('groups.owner.session')
        const actor = row.actor as Record<string, unknown> | undefined
        if (row.groupId !== groupId || typeof row.profileId !== 'string' || !ID.test(row.profileId) ||
            typeof row.ownerId !== 'string' || !/^[a-f0-9]{64}$/.test(row.ownerId) ||
            typeof row.epoch !== 'string' || !/^[a-f0-9]{64}$/.test(row.epoch) ||
            typeof actor?.memberId !== 'string' || !ID.test(actor.memberId) ||
            typeof actor.stay !== 'string' || !ID.test(actor.stay) ||
            !matches({ profileId: this.profileId, groupId, nativeProfile: row.profileId,
              owner: row.ownerId, epoch: row.epoch, memberId: actor.memberId, stay: actor.stay }) ||
            !current()) throw failure()
      } catch {
        throw failure('cannot_check')
      }
      const result = await send({ still: current })
      if (!current()) throw failure('cannot_check')
      return result
    }
  }

  /** Local worker only. A wake never gives the window access to sealed request inputs. */
  async calendarSession(groupId: string, signal: AbortSignal): Promise<(OwnerSession & { nativeProfile: string }) | undefined> {
    const offer = await this.permissionSession(groupId, signal)
    if (!offer?.watch || !offer.ownerTools || !offer.calendarWorker || !offer.rights || !offer.still()) return
    const reader = await this.privateSession(groupId, signal)
    if (!reader || reader.lifetime.aborted || !offer.still()) return
    const profile = this.personalProfile
    const owner = await this.liveOwner(groupId, offer, reader.lifetime)
    const session = this.session
    if (!owner || !session || !offer.still() || owner.port.lifetime.aborted) return
    const stop = new AbortController()
    const lifetime = AbortSignal.any([signal, owner.port.lifetime, stop.signal])
    const actor = { memberId: owner.port.memberId, stay: owner.port.stay }
    return {
      profileId: this.profileId, nativeProfile: owner.nativeProfile, groupId,
      ownerId: owner.owner, epoch: owner.epoch, actor, lifetime, now: Date.now,
      call: async (method, input, abort) => {
        if (!input || typeof input !== 'object' || !('groupId' in input) || input.groupId !== groupId)
          throw failure('access_denied')
        if (method === 'groups.owner.receipts.record') {
          if (Object.keys(input).length !== 3 || !('opId' in input) || typeof input.opId !== 'string' ||
              !/^[0-9a-f]{64}$/.test(input.opId) || !('receipt' in input) || !input.receipt ||
              typeof input.receipt !== 'object' || !('group' in input.receipt) || input.receipt.group !== groupId)
            throw failure('access_denied')
        } else if ((method !== 'groups.wake.verified' && method !== 'groups.wake.open') ||
            !('requestId' in input) || typeof input.requestId !== 'string' || !/^[0-9a-f]{32}$/.test(input.requestId) ||
            ('fence' in input) !== (method === 'groups.wake.open') ||
            Object.keys(input).length !== (method === 'groups.wake.open' ? 3 : 2)) throw failure('access_denied')
        const payload = structuredClone(input)
        const active = AbortSignal.any([lifetime, abort])
        const still = () => !active.aborted && offer.still() && this.personalProfile === profile &&
          actor.memberId === owner.port.memberId && actor.stay === owner.port.stay
        try {
          await owner.verify(active)
          const reply = await this.workerCall(session, groupId, { still }, 'calendar',
            identity => identity.nativeProfile === owner.nativeProfile && identity.owner === owner.owner &&
              identity.epoch === owner.epoch && identity.memberId === owner.port.memberId && identity.stay === owner.port.stay,
            guard => session.call(method, payload, true,
              (value): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value),
              guard))
          if (!still() || reply.events.length) throw failure('cannot_check')
          await owner.verify(active)
          if (!still()) throw failure('cannot_check')
          return reply.result
        } catch (error) {
          stop.abort()
          throw error
        }
      }
    }
  }

  async calendarPin(identity: CalendarIdentity, selection: {
    resourceId: string; isolatedProfileId: string; installationId: string; digest: string
  }, signal: AbortSignal) {
    const { groupId } = identity
    const entry = this.calendars.get(groupId)
    const { resourceId, isolatedProfileId, installationId, digest } = selection
    if (!entry || signal.aborted || entry.key !== revisionFromValue(identity) || !entry.still() ||
        entry.scope.isolatedProfileId !== isolatedProfileId || !installationId) return
    const period = entry.settings.personal()
    const live = AbortSignal.any([signal, period.lifetime])
    if (live.aborted || period.installation(resourceId).installationId !== installationId) return
    const choices = await entry.settings.signIn.discover(installationId, live)
    if (live.aborted || this.calendars.get(groupId) !== entry || !entry.still()) return
    const matches = choices?.filter(row => row.calendar === resourceId && row.digest === digest &&
      row.pin.installationId === installationId && row.pin.profileId === isolatedProfileId &&
      row.pin.grantId && revisionFromValue(row.pin) === digest)
    if (matches?.length === 1) return { calendar: resourceId, pin: structuredClone(matches[0].pin) }
  }

  calendarWork(identity: CalendarIdentity,
    ...args: Parameters<NonNullable<ReturnType<typeof calendarSettings>>['work']>) {
    const entry = this.calendars.get(identity.groupId)
    if (!entry || entry.key !== revisionFromValue(identity) || !entry.still()) return
    return entry.settings.work(...args)
  }

  hasCalendarOwner() {
    for (const groupId of this.calendars.keys()) if (this.calendarOwner(groupId)) return true
    return false
  }

  async privateSession(groupId: string, signal?: AbortSignal) {
    const scope = await this.readerScope(groupId, signal, privateCapabilities)
    if (scope) return this.readers.open(groupId, signal, scope.dispatch)
    return undefined
  }

  /** Composition supplies the verified Group-scoped owner session. A live watch
   * proves access to the Group, but cannot establish who owns the sealed stream. */
  async publicationSession(groupId: string, owner: OwnerSession | undefined, signal?: AbortSignal) {
    const watch = this.watches.get(groupId)
    if (!this.profileId || signal?.aborted || !watch || !this.liveReaderWatch(watch)) return undefined
    if (!owner || owner.profileId !== this.profileId || owner.groupId !== groupId ||
        typeof owner.ownerId !== 'string' || !owner.ownerId.trim() ||
        typeof owner.epoch !== 'string' || !owner.epoch.trim() ||
        !(owner.lifetime instanceof AbortSignal) || owner.lifetime.aborted ||
        typeof owner.call !== 'function' || typeof owner.now !== 'function' ||
        typeof owner.actor?.memberId !== 'string' || !owner.actor.memberId.trim() ||
        typeof owner.actor.stay !== 'string' || !owner.actor.stay.trim()) return undefined
    const { profileId, ownerId, epoch, lifetime, call, now } = owner
    const pinned = { profileId, groupId, ownerId, epoch, lifetime, call, now, actor: structuredClone(owner.actor) }
    const changed = new AbortController()
    const active = AbortSignal.any([pinned.lifetime, changed.signal, ...(signal ? [signal] : [])])
    const authenticated = () => {
      if (active.aborted) return false
      if (this.profileId === profileId && owner.lifetime === pinned.lifetime && sameReader(pinned, owner)) return true
      changed.abort()
      return false
    }
    const { session, watchId, revision } = watch
    const scope = await this.readerScope(groupId, active, publicationCapabilities, authenticated, pinned).catch(() => undefined)
    if (!scope || session !== this.session || watch !== this.watches.get(groupId) ||
        watchId !== watch.watchId || revision !== watch.revision || !authenticated()) return undefined
    const publisher = await this.readers.publication(groupId, active, scope.local)
    if (!publisher || publisher.lifetime.aborted || !authenticated()) return undefined
    return Object.freeze({ profileId, groupId, ownerId, epoch, ...publisher })
  }

  async requestSession(groupId: string, signal?: AbortSignal) {
    const scope = await this.readerScope(groupId, signal, caps =>
      caps.includes('groups.features') && requestOps.some(key => caps.includes(key)))
    if (scope) return this.readers.requested(groupId, scope.caps, signal, scope.dispatch)
    return undefined
  }

  async approvalSession(signal?: AbortSignal) {
    // This client's profile-local offer is independent of whichever Group a window shows.
    const scope = await this.readerScope(undefined, signal, () => true)
    if (scope) return this.readers.owner(scope.caps, signal, scope.dispatch, () => this.anyApprovalsUncapped())
    return undefined
  }

  private async readerScope(groupId: string | undefined, signal: AbortSignal | undefined,
    enabled: (caps: readonly string[]) => boolean, authenticated?: () => boolean, publisher?: OwnerSession) {
    if (groupId !== undefined && !validPermissionInput('groups.features', { groupId })) throw failure('invalid_params')
    if (this.disposed || signal?.aborted) throw failure()
    const era = this.era
    const generation = this.linkGeneration?.()
    for (let wait = this.gate?.(); wait; wait = this.gate?.()) await this.opened(wait, signal)
    if (this.disposed || signal?.aborted || era !== this.era) throw failure()
    const session = this.connect()
    const still = () => !this.disposed && !signal?.aborted && this.era === era && this.session === session &&
      !session.over && generation === this.linkGeneration?.() && (!authenticated || authenticated())
    const caps = await session.listed()
    if (!still()) throw failure()
    if (!enabled(caps)) return undefined
    let scoped = still
    if (groupId !== undefined) {
      const watch = this.watches.get(groupId)
      if (!watch || watch.session !== session) return undefined
      await watch.ready
      const { watchId, revision } = watch
      scoped = () => still() && watch === this.watches.get(groupId) &&
        this.liveReaderWatch(watch) && watch.watchId === watchId && watch.revision === revision
      if (!scoped()) return undefined
    }
    const run = async <T>(abort: AbortSignal, send: (guard: GroupSendGuard) => Promise<T>) => {
      const live = () => scoped() && !abort.aborted
      if (!live()) throw failure()
      for (let wait = this.gate?.(); wait; wait = this.gate?.()) await this.opened(wait, abort)
      if (!live()) throw failure()
      const inFlight = this.inFlight
      inFlight.active++
      try {
        const result = await send({ still: live })
        if (!live()) throw failure()
        return result
      } finally {
        inFlight.active--
      }
    }
    const dispatch: Dispatch = (op, input, abort) => run(abort, guard => {
      // An absent receipt is distinct from failure to confirm an operation.
      const valid = (v: unknown): v is Record<string, unknown> | null =>
        (op === 'groups.private.status' && v === null) || (!!v && typeof v === 'object' && !Array.isArray(v))
      return this.passing(session, op, input, groupId !== undefined, valid, guard)
    })
    const local = (op: PublicationOp | 'groups.features', input: unknown, abort: AbortSignal) =>
      run(abort, async guard => {
        if (!groupId || !publisher) throw failure('access_denied')
        const reply = await this.workerCall(session, groupId, guard,
          op === 'groups.features' ? 'features' : 'publication',
          identity => identity.owner === publisher.ownerId && identity.epoch === publisher.epoch &&
            identity.memberId === publisher.actor?.memberId && identity.stay === publisher.actor.stay,
          live => session.call(op, input, true,
            (value): value is Record<string, unknown> | 'absent' | 'unknown' | 'stale' =>
              (!!value && typeof value === 'object' && !Array.isArray(value)) ||
              (op === 'groups.owner.publication.lookup' && (value === 'absent' || value === 'unknown')) ||
              (op === 'groups.owner.publication.commit' && value === 'stale'), live)).catch((error: unknown) => {
          // A lost native acknowledgement on a still-live pipe permits only the
          // adapter's receipt lookup. Never renew a pass or retry the write here.
          if (error instanceof Refused && error.code === 'unavailable' && !error.events.length && guard.still())
            throw failure('uncertain')
          throw error
        })
        if (reply.events.length) throw failure('access_denied')
        return reply.result
      })
    return { caps, dispatch, local }
  }

  /** Bind the server's offer and subsequent operations to one Group on one client connection. */
  async permissionSession(groupId: string, signal?: AbortSignal) {
    if (!validPermissionInput('groups.features', { groupId })) throw failure('invalid_params')
    if (this.disposed || signal?.aborted) throw failure()
    // Responders can run without a window. A session that started with a
    // watch must never fall back to that path after losing its watch.
    const watch = this.watches.get(groupId)
    const permissionEpoch = watch?.permissionEpoch
    const watchRevision = watch?.revision
    const era = this.era
    const generation = this.linkGeneration?.()
    for (let wait = this.gate?.(); wait; wait = this.gate?.()) await this.opened(wait, signal)
    if (this.disposed || signal?.aborted || era !== this.era) throw failure()
    const session = this.connect()
    const still = () => !this.disposed && !signal?.aborted && this.era === era && this.session === session &&
      !session.over && generation === this.linkGeneration?.() && watch === this.watches.get(groupId) &&
      (!watch || (watch.session === session && this.liveReaderWatch(watch) && watch.permissionEpoch === permissionEpoch))
    const caps = await session.listed()
    if (!still()) throw failure()
    if (!caps.includes('groups.features')) {
      if (caps.some(key => key === 'groups.rights.answer' || key === 'groups.bots.reply.checked' || key.startsWith('groups.rights.')))
        throw failure('cannot_check')
      return undefined
    }
    const reply = await this.clientRequest('groups.features', { groupId }, { still })
    if (!still()) throw failure()
    const offered = reply.methods
    if (reply.partial !== undefined || reply.next !== undefined ||
        (reply.groupId !== undefined && reply.groupId !== groupId) ||
        !Array.isArray(offered) || !offered.every(key => typeof key === 'string')) throw failure('cannot_check')
    const enabled = (key: string) => caps.includes(key) && offered.includes(key)
    const roles = caps.includes('groups.roles') && enabled('groups.roles.list')
    const rights = caps.includes('groups.rights.answer') && caps.includes('groups.bots.reply.checked') && enabled('groups.rights.read')
    const methods = [...(roles ? roleOps.filter(enabled) : []), ...(rights ? rightOps.filter(enabled) : [])]
    const call = async (method: string, input: Record<string, unknown>, abort?: AbortSignal) => {
      const op = permissionOps.find(key => key === method)
      const status = op === 'groups.commands.status' && caps.includes(op) && methods.some(key => key.endsWith('.save') || key.endsWith('.remove'))
      if (!op || (!status && !methods.some(key => key === method)) || input.groupId !== groupId) throw failure('access_denied')
      const current = () => still() && !abort?.aborted
      if (!current()) throw failure()
      const result = await this.clientRequest(op, structuredClone(input), { still: current })
      if (!current()) throw failure()
      return result
    }
    // Handover risk can be known even without a live reader watch. This is
    // informational only. The separate private session authorizes each call.
    const privateEnabled = typeof reply.private === 'boolean' ? reply.private : undefined
    const privateVerified = verifiedPrivateOffer(groupId, reply) && privateCapabilities(caps)
    return { methods, roles, rights, call, still, privateEnabled, privateVerified,
      draftWorker: rights && privateEnabled === true && privateCapabilities(caps) && privateCapabilities(offered) &&
        draftOps.every(enabled) && approvalOps.every(enabled) && new Set(offered).size === offered.length,
      ownerTools: reply.ownerTools === true && enabled('groups.owner.tools.observe'),
      // A mixed profile can advertise local worker methods that this Group cannot use.
      calendarWorker: enabled('groups.wake.take') && calendarOperations.every(enabled),
      ...(watchRevision !== undefined ? { watchRevision } : {}),
      // Only to tell whether a later session is on this very watch.
      watch: watch as object | undefined,
      personal: personalMethods.filter(enabled),
      personalOps: [...admissionOps, ...phoneOps, ...rightOps].filter(key =>
        key === 'groups.owner.session' ? caps.includes(key) : enabled(key)) }
  }

  /** Only a verified Group grant may authorize a reply, including after a restart. */
  async responderRights(groupId: string) {
    for (let tries = 3; ; tries--) {
      // Nothing holds while a window or another bot has the live connection started or made again. That takes a moment,
      // and a bot told no would wait for seconds.
      const watch = this.watches.get(groupId)
      if (watch && !watch.leaving && !this.liveReaderWatch(watch)) await watch.ready.catch(() => undefined)
      const live = this.watches.get(groupId)
      try {
        const session = await this.permissionSession(groupId)
        if (!session?.still() || !session.rights) throw failure('cannot_check')
        return { mode: 'checked' as const, still: session.still, call: session.call }
      } catch (error) {
        const now = this.watches.get(groupId)
        if (!tries || !now || (now === live && !now.renewing)) throw error
      }
    }
  }

  async audience(place: GroupPermissionCalls['groups.audience'][0], signal?: AbortSignal): Promise<GroupAudience> {
    if (!validAudienceInput(place)) throw failure('invalid_params')
    const input = { ...place }
    const era = this.era
    const watch = this.watches.get(input.groupId)
    const still = () => !this.disposed && !signal?.aborted && era === this.era &&
      (!watch || this.watches.get(input.groupId) === watch)
    if (!still()) throw failure()
    const reply = await this.clientRequest('groups.audience', input, { still })
    if (!still()) throw failure()
    const result = readChannelAudience(input, reply)
    if (!result) throw failure('cannot_check')
    const current = this.watches.get(input.groupId)?.revision
    if (current && BigInt(current) > BigInt(result.version)) throw failure('stale_revision')
    return result
  }

  private async clientRequest(op: ManagedOp | 'groups.audience', input: Record<string, unknown>, guard?: GroupSendGuard): Promise<Record<string, unknown>> {
    if (this.disposed) throw failure()
    if (
      (op === 'groups.rights.save' || op === 'groups.personal.add') &&
      typeof input.about === 'string' &&
      input.about.length > 2000 &&
      (typeof input.groupId !== 'string' || !this.uncappedFor(input.groupId)?.botText)
    )
      throw failure('invalid_params')
    // Supplying a pass or updating issuer keys is part of a call already counted, inside passing().
    // The clear of an account that left does not wait for the gate.
    const clear = op === 'groups.hosted.clear'
    const internal = clear || op === 'groups.pass.supply' || op === 'groups.issuers.set'
    if (!clear) for (let wait = this.gate?.(); wait; wait = this.gate?.()) await this.opened(wait)
    const session = this.connect()
    const inFlight = this.inFlight
    if (!internal) inFlight.active++
    try {
      const valid = (value: unknown): value is Record<string, unknown> =>
        !!value && typeof value === 'object' && !Array.isArray(value)
      // Supplying a pass never asks for another one.
      if (internal) {
        const { result } = await session.call(op, input, false, valid, guard).catch((error: unknown) => {
          throw error instanceof DomainRpcError ? failure(error.code) : failure()
        })
        if (clear) {
          this.discoveredIds.clear()
          this.memberIds = this.listing = undefined
        }
        return result
      }
      const needsChat = op === 'groups.audience' || permissionOps.some(key => key === op) ||
        admissionOps.some(key => key === op) || phoneOps.some(key => key === op)
      const result = await this.passing(session, op, input, needsChat, valid, guard)
      if (needsChat && session !== this.session) throw failure()
      // Bots ask this first, also when no window is open.
      if (op === 'groups.features') queueMicrotask(() => this.silent.answered(input.groupId as string))
      return result
    } catch (error) {
      if (op === 'groups.features' && this.session === session && !session.over && !(guard && withdrawn(guard)) &&
          error instanceof DomainRpcError && SILENT.has(error.code))
        this.silent.lost(input.groupId as string)
      throw error
    } finally {
      if (!internal) inFlight.active--
    }
  }

  async close(): Promise<void> {
    this.disposed = true
    this.changes?.close()
    this.pictures?.close()
    this.remember((messages) => messages.flush())
    this.stopDrafts()
    this.phoneReviews.clear()
    this.computerAdds.clear()
    this.delegationWakes.invalidate()
    this.readers.clear()
    clearTimeout(this.reviving)
    this.silent.clear()
    await this.session?.close()
  }
}

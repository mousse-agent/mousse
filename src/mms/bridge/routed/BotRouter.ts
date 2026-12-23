import type { BotReachView, BotTagDelivery } from '../../../shared/bots/personal/botOutbox'
import { createHash, randomUUID } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { BOT_CHAT_STOP_TURN_VERSION, BOT_METHODS, BOT_PERSON_KEY, BOT_QUESTION_SEND_VERSION, BOT_SPOKEN_SEND_VERSION, type BotMethod, type BotMethodRow } from '../../../shared/bots/personal/methodTable'
import { MAX_BOT_CHAT_ATTACHMENTS, type BotChatAttachment, type BotComputerChoice, type BotElsewhereComputer } from '../../../shared/bots/personal/methods'
import { BOT_FILE_ACCESS_REFUSALS, isBotFileAccessRefusalReason } from '../../../shared/bots/personal/fileAccess'
import { BOT_DEVICES_REFUSALS, type BotDevicesRefusal } from '../../../shared/bots/personal/deviceAccess'
import { BOT_SETUP_REFUSALS, BOT_SETUP_REFUSAL_METHODS, isBotSetupRefusal } from '../../bots/setupRefusals'
import type { BotLevel } from '../../../shared/net/local'
import { isUnreachedCode, type ComputerFailureKind } from '../../../shared/bridge/computerErrors'
import { attachmentTooLargeText } from '../../../shared/bots/personal/attachments'
import {
  BOT_FILE_PICTURES_VERSION,
  BOT_LARGE_FILE_VERSION,
  BOT_LARGE_SEND_VERSION,
  BOT_SHOWN_FILE_VERSION,
  BOT_STAGE_PART_BYTES,
  REMOTE_BOT_FILE_BYTES,
  REMOTE_BOT_LARGE_FILE_BYTES,
  cleanBotFolderListing,
  isBotStageId,
  isShownFileRef,
  isSvgName,
  type BotFolderListing
} from '../../../shared/bots/personal/remoteFiles'
import {
  createRemoteBrowserFrameAssembler,
  isRemoteBrowserTabId,
  parseRemoteBrowserControl,
  parseRemoteBrowserControlAction,
  type RemoteBotBrowserControl,
  type RemoteBotBrowserControlParams,
  type RemoteBotBrowserViewResult
} from '../../../shared/bots/personal/remoteBrowser'
import type {
  BotTransferFinalizeResult,
  BotTransferImportResult,
  BotTransferPrepared,
  BotTransferReadChunk,
  BotTransferResult
} from '../../../shared/bots/personal/transfer'
import { Lanes } from './lanes'
import type { RemoteBotFile, RemoteBotFiles } from './remoteBotFiles'
import type { RemoteAppletIds, RemoteAppletOpened, RemoteBotApplets } from './remoteBotApplets'
import { isId, type BlobId, type NodeId } from '../../../shared/net'
import { NET_ERRORS } from '../../../shared/net/errors'
import { parseQualifiedId, qualifyId } from '../../../shared/threadRef'
import { isBotId } from '../../bots/definitions/BotDefinitionStore'
import type { BotChatService } from '../../bots/chat/BotChatService'
import type { BotMarksStore } from '../../bots/marks/BotMarksStore'
import { BotEngineError } from '../../bots/activation/BotEngine'
import { BotTransferError } from '../../bots/transfer/BotTransferService'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { HandlerContext } from '../../protocol/handlers'
import type { BotRouterPort } from '../../protocol/botRouterPort'
import type { RemoteBotMessage } from '../remote/RemoteBots'
import { AttachedBots, type AttachedBotEvent } from './attachedBots'
import { qualifyBotResult, type BotIdsHere } from './botIds'
import { outgoingMessageText, type QualifyContext } from '../../../shared/bridge/routedIds'
import { outgoingTo } from '../../protocol/remoteComputersPort'
import { computerOffline, computerOutdated, notAvailableRemotely, onlyThisComputer, routesForPerson, translateNetError, type ComputerRef } from './computerErrors'
import type { RemoteBotRegistry, RemoteBotRow } from './RemoteBotRegistry'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import type { RoutedClient } from './RoutedClient'
import { valueOfFile, type SendValue } from './sendUpload'
import {
  BOT_GRANT_REFUSALS,
  BOT_GRANT_SEND_VERSION,
  BOT_OFFERS_KEY,
  BOT_OFFERS_REPORTED,
  BOT_OFFERS_SEND_VERSION,
  BOT_OFFERS_VERSION,
  BOT_OFFER_REFUSALS,
  BOT_OFFER_RUN_KEY,
  MAX_CHAT_GRANT_RECIPIENTS,
  MAX_OFFER_STATE_IDS,
  OFFERED_ROW_PREFIX,
  isBotOfferRefusal,
  isOfferId,
  offerExpired,
  offerMessageProblem,
  type BotChatGrantEnd,
  type BotGrantApi,
  type BotGrantRefusal,
  type BotOfferApi,
  type BotOfferCard,
  type BotOfferOutcome,
  type BotOfferRefusal
} from '../../../shared/bots/personal/offers'
import { keptOfferOf } from '../../../shared/bots/personal/cards'
import { ChatGrants, type ChatGrant } from './chatGrants'

/**
 * The id of the row an offered message is kept under here (`BotChatService.keepOffered`): one per offer of one bot of one
 * computer, so a retry, a second window's Send or a Send after a restart finds it and never keeps it twice.
 */
export function offeredRowId(node: string, botId: string, offerId: string): string {
  return `${OFFERED_ROW_PREFIX}${createHash('sha256').update(`${node}\n${botId}\n${offerId}`).digest('hex').slice(0, 32)}`
}

/** A refusal of an offered message's Send, before anything was kept: its code, and the words the window shows. */
/** The method a bot's computer lists one folder of its files folder with, for another computer's window. */
const BOT_FOLDER_METHOD = 'bots.files.list'
const BOT_BROWSER_VIEW_METHOD = 'bots.browser.view'
const BOT_BROWSER_CONTROL_METHOD = 'bots.browser.control'
const REMOTE_BROWSER_DEADLINE_MS = 15_000

const offerRefused = (code: BotOfferRefusal, details?: Record<string, unknown>): DomainRpcError =>
  new DomainRpcError(code, BOT_OFFER_REFUSALS[code], { reason: code, ...details })
/** A refusal to open a chat grant: its code, and the words the window shows. */
const grantRefused = (code: BotGrantRefusal): DomainRpcError => new DomainRpcError(code, BOT_GRANT_REFUSALS[code], { reason: code })

/** An offer found in a bot's chat: its card as this computer was told it, and when the bot's computer made it. */
interface FoundOffer {
  card: BotOfferCard
  at: string
}

/**
 * The one bot of `grant` an offer names (`to`, by that bot's name here, in any case and spacing), when it takes offered
 * messages now (`nameOf` names only those); undefined when it names none of them, or two.
 */
function grantRecipient(grant: ChatGrant, to: string | undefined, nameOf: (botId: string) => string | undefined): string | undefined {
  const fold = (name: string): string => name.replace(/\s+/g, ' ').trim().toLowerCase()
  const wanted = to ? fold(to) : ''
  if (!wanted) return undefined
  const matches = grant.recipients.filter((id) => {
    const name = nameOf(id)
    return name !== undefined && fold(name) === wanted
  })
  return matches.length === 1 ? matches[0] : undefined
}

/** How long a read that has a copy here waits for the bot's computer before it answers from the copy, marked stale. */
const READ_WAIT_MS = 4_000
/** Keys a window sends that name this computer's own binding; the bot's computer has its own. */
const LOCAL_BINDING_KEYS = new Set(['profileId', 'expectedProfileId'])
/** How many times a lost outcome report is told on its own, the first retry this long after (then 4× longer each). */
const OUTCOME_TRIES = 5
const OUTCOME_RETRY_MS = 30_000
/** Owner's messages whose run token a resend reuses (the newest). */
const MAX_SENT_RUNS = 512

/**
 * Errors of a transfer's commit call that leave open whether the target committed: its reply was lost, the link went,
 * or the call ran out of time or was stopped. Any other error is the target refusing before it committed.
 */
const COMMIT_UNKNOWN_CODES = new Set(['outcome_uncertain', 'computer_offline', 'deadline_exceeded', 'cancelled'])
const commitMayHaveHappened = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code
  return !(error instanceof DomainRpcError) || (typeof code === 'string' && COMMIT_UNKNOWN_CODES.has(code))
}
/** The target's commit could not be confirmed after asking again: neither side may be rolled back. */
class CommitUnconfirmed extends Error {
  constructor() {
    super('The destination computer did not confirm the move.')
  }
}

/** The bot's computer has not given this device the chat grant: said plainly, not as an update to make. */
const chatNotAllowed = (computer: ComputerRef): DomainRpcError =>
  new DomainRpcError(
    'computer_forbidden',
    `This device is not allowed to chat with bots on ${computer.name}. Allow it in Settings, Devices, on the computer that manages your devices.`,
    { node: computer.node, name: computer.name, reason: 'capability' }
  )
const withoutKey = (params: Record<string, unknown>, key: string): Record<string, unknown> => Object.fromEntries(Object.entries(params).filter(([name]) => name !== key))
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const rowOf = (method: string): BotMethodRow | undefined =>
  Object.hasOwn(BOT_METHODS, method) ? (BOT_METHODS[method as BotMethod] as BotMethodRow) : undefined
/** Whether the result of bot method `method` is read by the bot rule, as its row declares (`BotMethodRow.refs`). */
const readsByBotRule = (row: BotMethodRow | BotMethod): boolean => {
  const refs = (typeof row === 'string' ? (BOT_METHODS[row] as BotMethodRow) : row).refs
  return refs !== 'none' && refs.keys === 'bot'
}

/** The files a window attaches to a message: each a file of this computer, by its full path. */
function attachmentsOf(value: unknown): BotChatAttachment[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_BOT_CHAT_ATTACHMENTS) throw new DomainRpcError('invalid_params', `Attach at most ${MAX_BOT_CHAT_ATTACHMENTS} files.`)
  return value.map((file) => {
    const { name, path } = (isRecord(file) ? file : {}) as { name?: unknown; path?: unknown }
    if (typeof name !== 'string' || !name.trim() || name.length > 255 || typeof path !== 'string' || !isAbsolute(path))
      throw new DomainRpcError('invalid_params', 'attachments names files by their full paths.')
    return { name, path }
  })
}

/** What a bot's computer takes from here: its largest file, and whether it takes an SVG. */
interface FilesTaken {
  limit: number
  svg: boolean
}

const MB = 1024 * 1024

/** A file's size, once it is known to be a file the bot's computer (`computer`) takes (`taken`). */
async function sizeOf(file: BotChatAttachment, computer: ComputerRef, taken: FilesTaken): Promise<number> {
  let found
  try {
    found = await stat(file.path)
  } catch {
    throw new DomainRpcError('bot_attachment_refused', `${file.name} is no longer there.`)
  }
  if (!found.isFile()) throw new DomainRpcError('bot_attachment_refused', `${file.name} is not a file.`)
  const outdated = (message: string): DomainRpcError => new DomainRpcError('bot_attachment_refused', message, { node: computer.node, name: computer.name, reason: 'computer_outdated' })
  if (!taken.svg && (isSvgName(file.name) || isSvgName(file.path))) throw outdated(`Update Mousse on ${computer.name} to send it SVG files.`)
  if (found.size === 0) throw new DomainRpcError('bot_attachment_refused', `${file.name} is empty.`)
  if (found.size > REMOTE_BOT_LARGE_FILE_BYTES) throw new DomainRpcError('bot_attachment_refused', attachmentTooLargeText(file.name, REMOTE_BOT_LARGE_FILE_BYTES))
  if (found.size > taken.limit)
    throw outdated(`${file.name} is larger than ${taken.limit / MB} MB. Update Mousse on ${computer.name} to send it files up to ${REMOTE_BOT_LARGE_FILE_BYTES / MB} MB.`)
  return found.size
}

/**
 * A file of `size` bytes as a value of a send (`valueOfFile`): its digest, worked out now off the daemon's turn, and its
 * bytes, read a bounded range at a time when they go, each only from the same file at the same version. A file that is
 * gone, replaced or written since is refused before another byte goes.
 */
async function fileValue(file: BotChatAttachment, size: number): Promise<SendValue> {
  const changed = (): DomainRpcError => new DomainRpcError('bot_attachment_refused', `${file.name} changed while it was sent. Send it again.`)
  const value = await valueOfFile(file.path, changed)
  if (value.size !== size) throw changed()
  return value
}

/**
 * A listed bot of another computer as a window's Bots list has it: its summary, and where it lives, with this computer's
 * bot level there (`full` sets it up from here), or why that level could not be read there.
 */
function windowRow(row: RemoteBotRow, level: BotLevel | undefined, levelProblem: ComputerFailureKind | 'unknown' | undefined, here: BotIdsHere): BotSummary {
  // What the feed adds for telling and reading is the viewing computer's own business, not the window's.
  const { botId: _botId, node, computerName, offline, readSeq: _readSeq, telling: _telling, activity: _activity, id, ...summary } = row
  const lives = {
    node,
    name: computerName,
    ...(level === 'full' ? { level: 'full' as const } : {}),
    ...(offline ? { offline } : {}),
    ...(levelProblem ? { levelProblem } : {})
  }
  return { ...(qualifyBotResult(node, summary, here) as Omit<BotSummary, 'id'>), id, lives }
}

export interface BotRouterOptions {
  /**
   * What became of the owner's tags in the chat of bot `botId` of computer `node` that this computer carried on to a
   * bot of a third computer (`BotCarrier.sent`): answered here for `bots.reach.list` of that chat, never asked there.
   */
  carried?(node: string, botId: string): BotTagDelivery[]
  /** Calls to other computers, on the transport their threads use (`ThreadRouter.client`). */
  client: Pick<RoutedClient, 'callBot' | 'botVersions' | 'takesBotSends' | 'sendToBot'>
  /** The other computers' bots as this one lists them, with the copies of their chats. */
  registry: Pick<RemoteBotRegistry, 'row' | 'rows' | 'onChange'> &
    Partial<Pick<RemoteBotRegistry, 'displayRows' | 'computers' | 'levelOn' | 'levelProblemOn' | 'levelRefused'>> & {
      chats: Pick<RemoteBotRegistry['chats'], 'open' | 'messages'> & Partial<Pick<RemoteBotRegistry['chats'], 'observe'>>
    }
  /** The copies here of the files those bots' chats show. Absent: none show, and none are kept of what is sent. */
  files?: Pick<RemoteBotFiles, 'fetch' | 'fetchWeb' | 'seed'>
  /** Those bots' applets, read and saved there, with the copies kept here. Absent: none open. */
  applets?: Pick<RemoteBotApplets, 'open' | 'save'>
  /** Whether a session with `node` is open now. */
  online(node: NodeId): boolean
  /** The name a person knows `node` by. */
  name(node: NodeId): string
  self(): string | undefined
  /** How text sent to `node` names threads (`ThreadRouter.outgoing`). */
  outgoing?(node: string): QualifyContext
  /**
   * The computer a helper identity is, as this one names it (`NetEngineService.nodeOfEndpoint`): a thread a bot started
   * on a further computer comes with it (`BotLaunchedThread.computerKey`). Absent: such a thread keeps its id.
   */
  computerOf?(key: string): NodeId | 'self' | undefined
  /** Whether Bridge is on: bots of other computers are reached at all. */
  enabled(): boolean
  /** Tells this computer's windows what a bot's chat in view says. */
  emit(type: AttachedBotEvent, data: Record<string, unknown>): void
  /** Hears when a window's connection closes, so its chats in view are let go. */
  onConnectionClosed?(listener: (id: string) => void): () => void
  /** Tests make the wait for a read shorter. */
  readWaitMs?: number
  /** Local personal bots service on this computer, used when moving a bot to or from this computer. */
  localBots?: () => BotChatService | undefined
  /** Marks kept on this computer (`bot-marks.json`): moved along when a bot transfers to a new ref. */
  marks?: Pick<BotMarksStore, 'move'>
  /** Called after a transfer finishes so remote bot feeds reconcile promptly. */
  onTransferred?: () => void
  /** Whether this computer blocked `node` (Settings, Devices): no offered message of its bots is sent here. */
  blocked?(node: NodeId): boolean
  /** Hears when a bot of this computer stops taking offered messages (Make private, About's switch): its grants end. */
  offersClosed?(listener: (botId: string) => void): () => void
  /** Tests: the clock and the times of chat grants. */
  now?(): number
  grantTimes?: { idleMs: number; maxMs: number }
}

/**
 * Sends a window's call about a bot of another of the user's computers to the computer it lives on, and brings back
 * what that computer answers, named as this computer names it.
 *
 * A call names its bot by a qualified id (`<node>:<botId>`), or names a computer and no bot (`node`, for `bots.create`
 * and New bot's choices). It is sent as that computer's own remote bot method (`remoteBotMethods`), which holds it to
 * the gate every other device meets there: the device's bot level, the bot's Devices, and for a chat turn the device's
 * thread ceiling. This side never decides what a device may do; it only refuses what can't go at all:
 *
 * - Only a window routes (`gui`). The command line, agents and bots of this computer never reach another computer's
 *   bot through this daemon, and are refused.
 * - A row the bot's computer keeps to its own window (`local`), or does not offer other devices yet (no `remote`), is
 *   refused here without asking.
 * - A plain id is this computer's bot: the call is not routed.
 * - Every call goes through `RoutedClient.callBot`, gated on the computer's one status: one that is offline, cut off for
 *   its version or no longer letting this one in is refused at once with that kind, and nothing is sent or kept to send
 *   later; one still connecting is waited for, briefly. A write whose reply is lost is found again by the same request
 *   id, never run twice.
 * - A read of a bot's chat waits at most four seconds, then answers from the copy kept here (`RemoteBotChats`),
 *   marked `stale`, also when its computer can't be reached now; other reads of such a computer fail at once.
 *
 * Nothing here is on a thread's or a turn's start, and a bot call takes none of the slots of large thread reads.
 */
/** The calls the bot's computer takes only from a person at a Mousse window (`BOT_PERSON_KEY`). */
const PERSON_METHODS: ReadonlySet<string> = new Set(['bots.chainHold.answer', 'bots.settings.undo', 'bots.systemInstructions.get', 'bots.systemInstructions.set', 'bots.sandbox.set', 'bots.sandbox.install', 'bots.fileAccess.set', 'bots.sandbox.launch', 'bots.sandbox.forward', 'bots.secrets.share', 'bots.secrets.list', 'bots.secrets.revoke'])

export class BotRouter implements BotRouterPort {
  readonly attached: AttachedBots
  /** Files sent to bots, one at a time per computer: their own lane, apart from bot calls and thread reads. */
  private readonly uploads = new Lanes(1)
  /** Window bindings whose end is already watched. */
  private readonly watched = new WeakSet<AbortSignal>()
  private readonly offClosed?: () => void
  /** The chat grants of this computer ("Allow for this chat"), in memory alone. */
  readonly grants: ChatGrants
  private readonly offGrantWatch: Array<() => void> = []

  constructor(private readonly options: BotRouterOptions) {
    this.attached = new AttachedBots({
      chats: options.registry.chats,
      openable: (node, botId) => {
        const row = options.registry.row(node, botId)
        return !!row && !row.offline && options.online(node) && options.enabled()
      },
      onChange: (listener) => options.registry.onChange(listener),
      emit: options.emit,
      here: () => this.here()
    })
    this.grants = new ChatGrants({
      now: () => this.now(),
      // Windows read the grant again (`bots.remote.grantState`); the event already tells them the bots changed.
      changed: (node, botId) => options.emit('bots.changed', { remote: true, grant: qualifyId(node, botId) }),
      ended: (grant) => this.expireGrantOffers(grant),
      ...(options.grantTimes ? { idleMs: options.grantTimes.idleMs, maxMs: options.grantTimes.maxMs } : {})
    })
    this.offClosed = options.onConnectionClosed?.((id) => {
      this.attached.dropLeases(id)
      this.grants.endWhere((grant) => grant.window === id, 'closed')
    })
    // A grant ends the moment its computer is blocked, removed, no longer lists the bot, or can't be reached.
    this.offGrantWatch.push(options.registry.onChange(() => this.checkGrants()))
    const offOffers = options.offersClosed?.((botId) => this.grants.endWhere((grant) => grant.recipients.includes(botId), 'private'))
    if (offOffers) this.offGrantWatch.push(offOffers)
    const offObserve = options.registry.chats.observe?.((node, botId, messages) => this.observed(node, botId, messages))
    if (offObserve) this.offGrantWatch.push(offObserve)
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  computer(node: NodeId): ComputerRef {
    return { node, name: this.options.name(node) }
  }

  /**
   * The other computers' bots as a window lists them beside this computer's own: each summary under its qualified id,
   * its threads named as this computer names them, and the computer it lives on (`lives`), offline while that computer
   * can't be reached. Read from memory and the copy on disk; it never waits on another computer.
   */
  list(ctx: HandlerContext): BotSummary[] {
    if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
    const registry = this.options.registry
    const here = this.here()
    const rows = registry.displayRows?.() ?? registry.rows()
    return rows.map((row) => windowRow(row, registry.levelOn?.(row.node), registry.levelProblemOn?.(row.node), here))
  }

  /**
   * The other computers a window may make a bot on or set bots up on (`bots.remote.list`'s `computers`): those where
   * this computer's bot level is Full, offline ones marked. Read from memory; it never waits on another computer.
   */
  computers(ctx: HandlerContext): BotElsewhereComputer[] {
    if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
    if (!this.options.enabled()) return []
    const self = this.selfNode()
    return (this.options.registry.computers?.() ?? []).flatMap((c) =>
      c.level === 'full' && c.node !== self
        ? [{ node: c.node, name: c.name, ...(c.offline || !this.options.online(c.node) ? { offline: true as const } : {}), ...(c.models ? { models: c.models } : {}) }]
        : []
    )
  }

  /**
   * Every paired computer other than this one, with online and Full-bot-access state, for the transfer computer picker.
   */
  allComputers(ctx: HandlerContext): BotComputerChoice[] {
    if (ctx.connection?.clientType !== 'gui' || ctx.connection.bridgeCaller)
      throw new DomainRpcError('forbidden', 'Only a Mousse window can list the bots of other computers.')
    if (!this.options.enabled()) return []
    const self = this.selfNode()
    return (this.options.registry.computers?.() ?? []).flatMap((c): BotComputerChoice[] => {
      if (c.node === self) return []
      // Offline is the link alone: a computer that turned bot access off has no bot feed here either, but is online.
      if (!this.options.online(c.node)) return [{ id: c.node, name: c.name, offline: true, unavailable: `${c.name} is offline.` }]
      if (c.level === 'full' && !c.offline) return [{ id: c.node, name: c.name }]
      return [{ id: c.node, name: c.name, unavailable: `Needs Full control on ${c.name}.` }]
    })
  }

  /** Other paired computers for local bot model choices (no window context required). */
  otherComputers(): Array<{ node: string; name: string; online: boolean; fullBotAccess: boolean }> {
    if (!this.options.enabled()) return []
    const self = this.selfNode()
    return (this.options.registry.computers?.() ?? []).flatMap((c) => {
      if (c.node === self) return []
      const online = !c.offline && this.options.online(c.node)
      return [{ node: c.node, name: c.name, online, fullBotAccess: online && c.level === 'full' }]
    })
  }

  /** Whether this computer currently reaches `node` online with Full bot access. */
  hasFullBotAccess(node: string): boolean {
    if (!this.options.enabled() || !isId('node', node)) return false
    return this.options.online(node) && this.options.registry.levelOn?.(node) === 'full'
  }

  /**
   * Moves a personal bot from its current computer (this computer or another paired computer) to `targetNode`
   * (`'this_computer'` or another paired computer's node id).
   *
   * Three-phase transfer:
   * 1. Prepare on source (lock, quiesce active runs, snapshot bundle & files).
   * 2. Stream bundle + file chunks to target and atomically commit on target.
   *    Any failure before commit aborts target staging and rolls back source lock/pause cleanly.
   * 3. Once target has durably committed, finalize retirement on source so no duplicate active bot remains.
   */
  async transfer(ctx: HandlerContext, botId: string, targetNode: string): Promise<BotTransferResult> {
    if (ctx.connection?.clientType !== 'gui' || ctx.connection.bridgeCaller)
      throw new DomainRpcError('forbidden', 'Only a Mousse window can move a bot.')
    const sourceRef = parseQualifiedId(botId)
    const sourceNode: NodeId | 'this_computer' = sourceRef ? (sourceRef.node as NodeId) : 'this_computer'
    const rawBotId = sourceRef ? sourceRef.id : botId
    if (!isBotId(rawBotId)) throw new DomainRpcError('invalid_params', 'botId is not a valid bot.')
    const self = this.selfNode()
    if (sourceNode !== 'this_computer' && sourceNode === self)
      throw new DomainRpcError('invalid_params', 'That bot is on this computer. Use its own id.')
    if (targetNode !== 'this_computer' && !isId('node', targetNode))
      throw new DomainRpcError('invalid_params', 'targetNode is not a valid computer.')
    const resolvedTarget: NodeId | 'this_computer' =
      targetNode === 'this_computer' || targetNode === self ? 'this_computer' : (targetNode as NodeId)
    if (sourceNode === resolvedTarget)
      throw new DomainRpcError('invalid_params', 'This bot is already on that computer.')
    if ((sourceNode !== 'this_computer' || resolvedTarget !== 'this_computer') && !this.options.enabled()) {
      const peer = (sourceNode !== 'this_computer' ? sourceNode : resolvedTarget) as NodeId
      throw computerOffline(this.computer(peer))
    }
    if (sourceNode !== 'this_computer' && !this.options.online(sourceNode)) throw computerOffline(this.computer(sourceNode))
    if (resolvedTarget !== 'this_computer' && !this.options.online(resolvedTarget)) throw computerOffline(this.computer(resolvedTarget))

    const signal = ctx.connection?.lifetime
    const requireLocal = (): BotChatService => {
      const service = this.options.localBots?.()
      if (!service) throw new DomainRpcError('bots_unavailable', 'Bots are unavailable on this computer.')
      return service
    }
    const wrapLocal = async <T>(fn: () => T | Promise<T>): Promise<T> => {
      try {
        return await fn()
      } catch (error) {
        if (error instanceof DomainRpcError) throw error
        if (error instanceof BotTransferError || error instanceof BotEngineError)
          throw new DomainRpcError(error.code, error.message)
        throw error
      }
    }
    const callPeer = async (node: NodeId, method: string, params: Record<string, unknown>, options: { write: boolean; idem?: string }): Promise<unknown> => {
      try {
        return await this.options.client.callBot(node, method, params, {
          write: options.write,
          ...(options.idem ? { idem: options.idem } : {}),
          ...(signal ? { signal } : {})
        })
      } catch (error) {
        const reason = (error as { details?: { reason?: unknown } } | null)?.details?.reason
        if (reason === 'bots_full_needed') this.options.registry.levelRefused?.(node)
        throw error
      }
    }

    const transferId = `trf_${randomUUID().replaceAll('-', '')}`
    const sourcePrepare = (): Promise<BotTransferPrepared> =>
      sourceNode === 'this_computer'
        ? wrapLocal(() => requireLocal().transferPrepare(rawBotId, transferId))
        : (callPeer(sourceNode, 'bots.transfer.prepare', { botId: rawBotId, transferId }, { write: true, idem: `${transferId}:prepare` }) as Promise<BotTransferPrepared>)

    const sourceRead = (kind: 'bundle' | 'file', path: string | undefined, offset: number): Promise<BotTransferReadChunk> =>
      sourceNode === 'this_computer'
        ? wrapLocal(() => requireLocal().transferRead(rawBotId, transferId, kind, path, offset))
        : (callPeer(sourceNode, 'bots.transfer.read', { botId: rawBotId, transferId, kind, ...(path !== undefined ? { path } : {}), offset }, { write: false }) as Promise<BotTransferReadChunk>)

    const sourceFinalize = (action: 'commit' | 'abort'): Promise<BotTransferFinalizeResult> =>
      sourceNode === 'this_computer'
        ? wrapLocal(() => requireLocal().transferFinalize(rawBotId, transferId, action))
        : (callPeer(sourceNode, 'bots.transfer.finalize', { botId: rawBotId, transferId, action }, { write: true, idem: `${transferId}:finalize:${action}` }) as Promise<BotTransferFinalizeResult>)

    const targetStage = (
      input: { kind: 'bundle' | 'file'; path?: string; size: number; offset: number; dataB64: string },
      idem: string
    ): Promise<BotTransferImportResult> =>
      resolvedTarget === 'this_computer'
        ? wrapLocal(() => requireLocal().transferImportStage(transferId, input))
        : (callPeer(resolvedTarget, 'bots.transfer.import', { transferId, op: 'stage', ...input }, { write: true, idem }) as Promise<BotTransferImportResult>)

    const targetCommit = (input: { bundleSize: number; bundleSha256: string; fileCount: number }): Promise<BotTransferImportResult> =>
      resolvedTarget === 'this_computer'
        ? wrapLocal(() => requireLocal().transferImportCommit(transferId, input))
        : (callPeer(resolvedTarget, 'bots.transfer.import', { transferId, op: 'commit', ...input }, { write: true, idem: `${transferId}:commit` }) as Promise<BotTransferImportResult>)

    const targetAbort = (): Promise<BotTransferImportResult> =>
      resolvedTarget === 'this_computer'
        ? wrapLocal(() => requireLocal().transferImportAbort(transferId))
        : (callPeer(resolvedTarget, 'bots.transfer.import', { transferId, op: 'abort' }, { write: true, idem: `${transferId}:abort` }) as Promise<BotTransferImportResult>)

    // Phase 1: prepare on source (quiesces active runs and locks the bot against mutations).
    const prepared = await sourcePrepare()
    let imported: { imported: true; bot: BotSummary; modelsNeedPick?: boolean }
    try {
      // Phase 2a: stream bundle JSON chunks to target.
      let offset = 0
      for (let part = 0; ; part += 1) {
        const chunk = await sourceRead('bundle', undefined, offset)
        const bytesLen = Buffer.from(chunk.dataB64, 'base64').length
        await targetStage(
          { kind: 'bundle', size: prepared.bundleSize, offset: chunk.offset, dataB64: chunk.dataB64 },
          `${transferId}:b:${part}`
        )
        if (chunk.done) break
        if (bytesLen <= 0) throw new DomainRpcError('bad_reply', 'Transfer stopped making progress while reading bot data.')
        offset = chunk.offset + bytesLen
      }
      // Phase 2b: stream every file from the bot's files folder to target.
      for (let fi = 0; fi < prepared.files.length; fi += 1) {
        const file = prepared.files[fi]!
        let fileOffset = 0
        for (let part = 0; ; part += 1) {
          const chunk = await sourceRead('file', file.path, fileOffset)
          const bytesLen = Buffer.from(chunk.dataB64, 'base64').length
          await targetStage(
            { kind: 'file', path: file.path, size: file.size, offset: chunk.offset, dataB64: chunk.dataB64 },
            `${transferId}:f:${fi}:${part}`
          )
          if (chunk.done) break
          if (bytesLen <= 0) throw new DomainRpcError('bad_reply', `Transfer stopped making progress while reading ${file.path}.`)
          fileOffset = chunk.offset + bytesLen
        }
      }
      // Phase 2c: verify and atomically commit on target.
      const commitInput = { bundleSize: prepared.bundleSize, bundleSha256: prepared.bundleSha256, fileCount: prepared.files.length }
      let commitResult: BotTransferImportResult
      try {
        commitResult = await targetCommit(commitInput)
      } catch (error) {
        if (!commitMayHaveHappened(error)) throw error
        // The target may have committed before its reply was lost: ask again. The same transfer id (and idempotency
        // key) answers the saved result, or commits now if it had not.
        try {
          commitResult = await targetCommit(commitInput)
        } catch (again) {
          if (!commitMayHaveHappened(again)) throw again
          throw new CommitUnconfirmed()
        }
      }
      if (!commitResult || !('imported' in commitResult) || !commitResult.imported) {
        throw new DomainRpcError('bad_reply', 'The destination computer did not confirm the moved bot.')
      }
      imported = commitResult
    } catch (error) {
      if (error instanceof CommitUnconfirmed) {
        // Neither side is rolled back: the target may hold the bot now. The source stays paused (its transfer expires
        // without resuming it), so two active copies never exist; the owner checks the target first.
        const targetLabel = resolvedTarget === 'this_computer' ? 'this computer' : this.options.name(resolvedTarget)
        const sourceLabel = sourceNode === 'this_computer' ? 'this computer' : this.options.name(sourceNode)
        throw new DomainRpcError(
          'outcome_uncertain',
          `${targetLabel} did not confirm the move. The bot stays paused on ${sourceLabel}; check ${targetLabel} before resuming it.`
        )
      }
      // Roll back both sides so no partial copy exists on target and the source bot remains intact.
      await targetAbort().catch(() => undefined)
      await sourceFinalize('abort').catch(() => undefined)
      throw error
    }

    const bot: BotSummary =
      resolvedTarget === 'this_computer'
        ? imported.bot
        : {
            ...(qualifyBotResult(resolvedTarget, imported.bot, this.here()) as BotSummary),
            id: qualifyId(resolvedTarget, rawBotId),
            lives: { node: resolvedTarget, name: this.options.name(resolvedTarget), level: 'full' }
          }

    // Pins and mutes move before the source is retired: its removal can reach this computer's feed first and drop
    // the old ref's marks.
    try {
      this.options.marks?.move(botId, bot.id)
    } catch {
      // Marks are local UI preferences; never fail a completed transfer over them.
    }

    // Phase 3: target has durably committed — retire the source copy permanently.
    const warnings: string[] = []
    try {
      await sourceFinalize('commit')
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const sourceLabel = sourceNode === 'this_computer' ? 'this computer' : this.options.name(sourceNode)
      // The old copy stays paused there (its transfer lock expires without resuming it): never two active copies.
      warnings.push(`The bot moved, but its old copy on ${sourceLabel} could not be removed (${detail}). It stays paused there; delete it on ${sourceLabel}.`)
    }

    try {
      this.options.onTransferred?.()
    } catch {
      // Remote feeds will still reconcile on their regular schedule.
    }
    this.options.emit('bots.changed', { botId: bot.id, remote: true })

    return {
      bot,
      previousBotId: botId,
      targetNode: resolvedTarget,
      ...(imported.modelsNeedPick ? { modelsNeedPick: true } : {}),
      ...(warnings.length ? { warnings } : {})
    }
  }

  async dispatch(ctx: HandlerContext, method: string, params: unknown): Promise<{ result: unknown } | undefined> {
    const row = rowOf(method)
    if (!row || !isRecord(params)) return undefined
    // A method of this computer alone about one device (`bots.forDevice.*`): its `node` says which, not where it runs.
    if (row.level === 'local' && row.local.keys.includes('node')) return undefined
    const ref = parseQualifiedId(params.botId)
    const target = params.node
    // A plain id, and no computer named: this computer's bot.
    if (!ref && target === undefined) return undefined
    if (target !== undefined && (typeof target !== 'string' || !isId('node', target)))
      throw new DomainRpcError('invalid_params', 'node is not a computer.')
    if (ref && target !== undefined && target !== ref.node)
      throw new DomainRpcError('invalid_params', 'A bot lives on one computer: name it by its id alone.')
    const node = (ref?.node ?? target) as NodeId
    // A chat of a bot of another computer offers this computer's own bots to tag in the window; the marks of tags this
    // computer carried are kept here, so it answers that computer's chat itself (`BotCarrier`).
    if (method === 'bots.reach.list' && ref) {
      if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
      return { result: { bots: [], sent: this.options.carried?.(ref.node, ref.id) ?? [] } satisfies BotReachView }
    }
    const computer = this.computer(node)
    if (!this.options.enabled()) throw computerOffline(computer)
    // A person on this computer routes, from a window or the command line; a routed call never goes on to a third.
    if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
    if (node === this.selfNode())
      throw new DomainRpcError('invalid_params', 'That bot is on this computer. Use its own id.')
    // Kept to the bot's own computer (a `local` row has no `remote`), or not offered to other devices yet: never asked.
    if (!row.remote) throw notAvailableRemotely(computer, method)
    // Browser view/control use dedicated ephemeral local GUI methods so they never enter replay/retry paths.
    if (method === BOT_BROWSER_VIEW_METHOD || method === BOT_BROWSER_CONTROL_METHOD)
      throw new DomainRpcError('invalid_params', 'Use bots.remote.browserView or bots.remote.browserControl for remote bot browsers.')
    // A bot's message to another bot goes from this computer's bot engine alone: no window speaks as a bot.
    if (row.remote.fromBot) throw new DomainRpcError('forbidden', 'Only a bot sends a message as a bot.')
    // A message's files go ahead of it (`bots.stage`); the message names what they became there.
    const sending = method === 'bots.chat.send'
    const files = sending ? attachmentsOf(params.attachments) : []
    // What the bot's computer holds is named by the files a window attaches, never by a window itself.
    if (sending && params.staged !== undefined) throw new DomainRpcError('invalid_params', 'Attach files by their paths.')
    let given = sending ? Object.fromEntries(Object.entries(params).filter(([key]) => key !== 'attachments')) : params
    // A picture drawn as wide as its box only from a computer that draws one (version 2); an older one gets the picture.
    if (method === 'bots.chat.webPicture' && given.width !== undefined && ((await this.options.client.botVersions(node))?.[method] ?? 1) < BOT_FILE_PICTURES_VERSION) given = withoutKey(given, 'width')
    // The revision a save of the system instructions was made from, only to a computer that checks it (version 2); an
    // older one refuses the key, and saves as before without it.
    if (method === 'bots.systemInstructions.set' && given.expectedRevision !== undefined && ((await this.options.client.botVersions(node))?.[method] ?? 1) < 2) given = withoutKey(given, 'expectedRevision')
    // A person's call: marked here, for a window's call only (the command line answers no held chain and reads or edits no
    // bot's system instructions), and never taken from the caller.
    const person = PERSON_METHODS.has(method)
    const owner = this.ownerParams(method, row.remote, person ? withoutKey(given, BOT_PERSON_KEY) : given, ref?.id, [...(person ? [BOT_PERSON_KEY] : []), ...(sending ? [BOT_OFFERS_KEY, BOT_OFFER_RUN_KEY] : [])])
    if (person && ctx.connection.clientType === 'gui') owner[BOT_PERSON_KEY] = 'person'
    // The owner's words name this computer's threads by plain links: named with this computer there, so the bot (and its
    // reply, read back here) never takes them for threads of its own (`outgoingMessageText`, as for a thread's message).
    if (sending && typeof owner.text === 'string') owner.text = outgoingMessageText(owner.text, outgoingTo({ self: () => this.selfNode(), outgoing: this.options.outgoing }, node))
    // This computer takes offered messages (issue #2490): said with the owner's message to a bot's computer that takes the
    // word (`bots.chat.send` version 3), so a chat turn it starts may offer one here; from version 4 it also hears what
    // becomes of them, and a message from the window holding the chat's grant carries a run token the turn's offers
    // carry back. Never taken from the caller.
    if (sending && ref) {
      const version = await this.sendVersion(node, 'bots.chat.send')
      if (version >= BOT_GRANT_SEND_VERSION) {
        owner[BOT_OFFERS_KEY] = BOT_OFFERS_REPORTED
        const run = this.runFor(node, ref.id, ctx.connection.id, params.clientRequestId)
        if (run) owner[BOT_OFFER_RUN_KEY] = run
      } else if (version >= BOT_OFFERS_SEND_VERSION) owner[BOT_OFFERS_KEY] = BOT_OFFERS_VERSION
    }
    // A voice chat's message to a bot's computer from before `spoken`: sent as typed, as to an older daemon here.
    if (sending && ref && owner.spoken !== undefined && (await this.sendVersion(node, 'bots.chat.send')) < BOT_SPOKEN_SEND_VERSION) delete owner.spoken
    // Which question a reply answers, to a bot's computer from before `questionId`: it answers the message's first question.
    if (sending && ref && owner.questionId !== undefined && (await this.sendVersion(node, 'bots.chat.send')) < BOT_QUESTION_SEND_VERSION) delete owner.questionId
    // A Stop of the turn shown to a bot's computer from before `activationId`: it stops the owner's reply, as it always did there.
    if (method === 'bots.chat.stop' && owner.activationId !== undefined && (await this.sendVersion(node, method)) < BOT_CHAT_STOP_TURN_VERSION) delete owner.activationId
    // Make private from this window (`offers: false`): the bot takes no offered messages on its computer either, when
    // that computer takes the word (`bots.devices.set` version 2); an older one keeps them as they were.
    if (method === 'bots.devices.set' && owner.offers !== undefined) {
      if (owner.offers !== false) throw new DomainRpcError('invalid_params', 'offers is false: Make private closes them.')
      if ((await this.sendVersion(node, method)) < 2) delete owner.offers
    }
    // The devices the window was shown, to a computer from before the word (version 3).
    if (method === 'bots.devices.set' && owner.listed !== undefined && (await this.sendVersion(node, method)) < 3) delete owner.listed
    // Who reaches the bot changes from here (Make private among them): its chat's grant ends first, whatever that answers.
    if (method === 'bots.devices.set' && ref) this.grants.end(node, ref.id, 'private')
    const write = row.remote.mutating
    // Nothing is kept here to send later: the client refuses a call to a computer it does not reach at once.
    const signal = ctx.connection?.lifetime
    if (method === 'bots.chat.list' && ref) return { result: await this.chatList(node, ref.id, owner, signal) }
    if (files.length && ref) return { result: await this.sendWithFiles(node, ref.id, owner, files, signal) }
    let raw: unknown
    try {
      raw = await this.options.client.callBot(node, method, owner, {
        write,
        ...(write && typeof params.clientRequestId === 'string' && params.clientRequestId ? { idem: params.clientRequestId } : {}),
        ...(signal ? { signal } : {})
      })
    } catch (error) {
      const reason = (error as { details?: { reason?: unknown } } | null)?.details?.reason
      // Refused there for this computer's bot level: its setup greys now, and the level is asked again.
      if (reason === 'bots_full_needed') this.options.registry.levelRefused?.(node)
      if (method === 'bots.fileAccess.set' && error instanceof DomainRpcError && error.code === 'conflict' && isBotFileAccessRefusalReason(reason))
        throw new DomainRpcError(error.code, BOT_FILE_ACCESS_REFUSALS[reason], error.details)
      // A pick that computer refused before it made anything (`BotCreateModelRefused`): certain, as for a bot made here.
      if (method === 'bots.create' && reason === 'model_unavailable' && error instanceof DomainRpcError && error.code === 'conflict')
        throw new DomainRpcError('model_unavailable', BOT_SETUP_REFUSALS.model_unavailable(), error.details)
      // Held bot messages already answered there: the same refusal as for a bot of this computer.
      if (reason === 'hold_settled') throw new DomainRpcError('hold_settled', 'These were already answered. The chat shows what waits now.')
      // Refused with no reason: a computer from before answers from other devices (it does not list the method) needs
      // an update; one that lists it refused this device's chat grant there, which an update does not change.
      if (person && error instanceof DomainRpcError && error.code === 'computer_forbidden' && reason === 'unknown')
        throw (await this.offers(node, method)) ? chatNotAllowed(computer) : computerOutdated(computer, method)
      // A device choice refused there before it ran: the window's own wrong params, said in its words.
      if (typeof reason === 'string' && Object.hasOwn(BOT_DEVICES_REFUSALS, reason))
        throw new DomainRpcError('invalid_params', BOT_DEVICES_REFUSALS[reason as BotDevicesRefusal], (error as { details?: unknown }).details)
      // A kind of choice that computer does not know (a Mousse from before All my devices) is refused with no word of why.
      if ((method === 'bots.devices.set' || method === 'bots.create') && owner.access !== undefined && (error as Error).message === NET_ERRORS.bad_request.message)
        throw new DomainRpcError('invalid_params', `${computer.name} doesn't know this choice of devices. Update Mousse there, or pick the devices one by one.`, (error as { details?: unknown }).details)
      // A custom slot or a schedule refused there before it ran: said in the words its computer uses, from these params.
      if (BOT_SETUP_REFUSAL_METHODS.includes(method) && isBotSetupRefusal(reason))
        throw new DomainRpcError('invalid_params', BOT_SETUP_REFUSALS[reason](params), (error as { details?: unknown }).details)
      throw error
    }
    return { result: readsByBotRule(row) ? qualifyBotResult(node, raw, this.here()) : raw }
  }

  /**
   * Whether `node` hands over a picture a message shows outside the bot's files folder (`bots.chat.file` version 4);
   * undefined when that can't be asked now.
   */
  private async takesShownPictures(node: NodeId): Promise<boolean | undefined> {
    try {
      return ((await this.options.client.botVersions(node))?.['bots.chat.file'] ?? 1) >= BOT_SHOWN_FILE_VERSION
    } catch {
      return undefined
    }
  }

  /** The version `node` says it takes `method` at (`net.info`); 0 when it does not say or can't be asked. */
  private async sendVersion(node: NodeId, method: string): Promise<number> {
    try {
      return (await this.options.client.botVersions(node))?.[method] ?? 0
    } catch {
      return 0
    }
  }

  // -- Offered messages (issue #2490) ---------------------------------------------------------------------------------
  //
  // A bot of another computer, in a chat turn the owner's message from here started, offers a message for a bot of this
  // computer (`bot_offer`). Its computer keeps the offer in the bot's chat; this computer reads it on the chat stream it
  // opened and keeps a copy (`RemoteBotChats`). It is sent here by a person's Send at a window, or on its own while that
  // chat's grant is open ("Allow for this chat"): either way the offer is checked against that copy (never what a window
  // says it is), the bot it goes to and this computer's own limits, and kept in one transaction
  // (`BotChatService.keepOffered`). The offering computer is told what became of it (`bots.offers.outcome`), by this
  // computer's call: it never calls here, so it works one way.

  /** Offers whose Send runs now: a second Send of one meanwhile (another window's) is `offer_busy`. */
  private readonly offering = new Set<string>()
  /** Outcomes the offering computer took, so each is told once while this computer runs (a lost one is told again). */
  private readonly told = new Map<string, BotOfferOutcome>()
  private closed = false
  /** Lost outcome reports waiting to be told again. */
  private readonly retries = new Set<ReturnType<typeof setTimeout>>()
  /**
   * The run token each owner's message carried when it was first sent, by its request id: a resend carries the same one
   * (or none), so the bot's computer takes it as the same message even after the chat's grant opened or ended.
   */
  private readonly sentRuns = new Map<string, string | null>()

  /** The run token for an owner's message: the one it was first sent with, else a new one if its window holds the grant. */
  private runFor(node: NodeId, botId: string, window: string, requestId: unknown): string | undefined {
    if (typeof requestId !== 'string') return undefined
    const key = `${node}\n${botId}\n${requestId}`
    if (this.sentRuns.has(key)) return this.sentRuns.get(key) ?? undefined
    const run = this.grants.issueRun(node, botId, window)
    this.sentRuns.set(key, run ?? null)
    if (this.sentRuns.size > MAX_SENT_RUNS) this.sentRuns.delete(this.sentRuns.keys().next().value!)
    return run
  }

  /**
   * Send on an offered message: `botId` is the offering bot's qualified id, `messageId` and `seq` the row its offer is on,
   * `message` the words the window showed and `to` the bot here it goes to. Refused before anything is kept, each with
   * its code (`BOT_OFFER_REFUSALS`): another caller than a person at a window here; an offer kept already for another bot
   * (`offer_sent`; for the same bot it answers as kept, `replayed`); an offer not in this computer's copy of the chat
   * and not read from its computer either (`offer_unknown`; `offer_offline` while that computer can't be reached); one
   * that is not this computer's (`offer_not_here`), whose words are not the window's (`offer_changed`), or that expired
   * (past its time, or made under a grant that is not open now: `offer_expired`); then what `commitOffer` refuses.
   */
  async offerSend(ctx: HandlerContext, input: BotOfferApi['bots.remote.offerSend']['params']): Promise<BotOfferApi['bots.remote.offerSend']['result']> {
    // A person at a Mousse window of this computer: never its command line, an agent, a bot or another computer.
    if (ctx.connection?.clientType !== 'gui' || ctx.connection.bridgeCaller)
      throw new DomainRpcError('forbidden', 'Only a person at a Mousse window on this computer sends an offered message.')
    const { node, botId } = this.offeringBot(input.botId)
    if (!isOfferId(input.offerId) || !isBotId(input.to) || typeof input.messageId !== 'string' || !input.messageId || !Number.isSafeInteger(input.seq) || input.seq < 1)
      throw new DomainRpcError('invalid_params', 'An offer is named by its bot, row, id and the bot here it goes to.')
    if (typeof input.message !== 'string' || offerMessageProblem(input.message)) throw offerRefused('too_large')
    const local = this.options.localBots?.()
    if (!local) throw new DomainRpcError('bots_unavailable', 'Bots are unavailable on this computer.')
    const rowId = offeredRowId(node, botId, input.offerId)
    // Kept already: answered from here, whether the offering computer can be reached or not.
    const kept = local.offerKept(rowId)
    if (kept) {
      if (kept.to.botId !== input.to) throw offerRefused('offer_sent', { to: kept.to })
      return { state: 'delivered', delivered: kept, replayed: true }
    }
    const key = `${node}\n${botId}\n${input.offerId}`
    if (this.offering.has(key)) throw offerRefused('offer_busy')
    this.offering.add(key)
    try {
      const found = await this.offerOf(node, botId, input.messageId, input.seq, input.offerId)
      if (!found.card.forYou) throw offerRefused('offer_not_here')
      if (found.card.message !== input.message) throw offerRefused('offer_changed')
      // Checked right before the commit, with nothing awaited from here on. One found expired here: its computer hears so.
      let done: ReturnType<BotRouter['commitOffer']>
      try {
        done = this.commitOffer(node, botId, found, input.to)
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'offer_expired') this.tellOutcome(node, botId, found.card, 'expired')
        throw error
      }
      this.tellOutcome(node, botId, found.card, 'delivered', done.delivered.to.name)
      return { state: 'delivered', delivered: done.delivered, ...(done.replayed ? { replayed: true as const } : {}) }
    } finally {
      this.offering.delete(key)
    }
  }

  /**
   * The one commit of an offered message here, by Send or by a grant, synchronous from its last check to the
   * transaction, so nothing changes in between: an offer past its time, or made under a grant that is not open now
   * (`offer_expired`); a bot of that computer this computer no longer lists, or a computer it blocked
   * (`sender_blocked`); then what `keepOffered` refuses in its transaction (the bot here takes offered messages, the
   * hour's limit, one receipt per offer).
   */
  private commitOffer(node: NodeId, botId: string, found: FoundOffer, to: string): ReturnType<BotChatService['keepOffered']> {
    const local = this.options.localBots?.()
    if (!local) throw new DomainRpcError('bots_unavailable', 'Bots are unavailable on this computer.')
    if (this.expired(node, botId, found)) throw offerRefused('offer_expired')
    const listed = this.options.registry.row(node, botId)
    if (!this.options.enabled() || !listed || this.options.blocked?.(node)) throw offerRefused('sender_blocked')
    try {
      return local.keepOffered({ rowId: offeredRowId(node, botId, found.card.offerId), to, fromName: listed.name, computer: this.options.name(node), message: found.card.message })
    } catch (error) {
      if (error instanceof BotEngineError && isBotOfferRefusal(error.code)) throw offerRefused(error.code, error.details)
      if (error instanceof BotEngineError) throw new DomainRpcError(error.code, error.message, error.details)
      throw error
    }
  }

  /** Whether an offer is expired here: past its time, or made under a grant (its run token) that is not open now. */
  private expired(node: NodeId, botId: string, found: FoundOffer): boolean {
    return offerExpired(found.at, this.now()) || (found.card.run !== undefined && !this.grants.holds(node, botId, found.card.run))
  }

  /**
   * What a window showing an offering bot's chat needs: the bots here an offer may go to, of the offers `offerIds` those
   * kept here (to whom, when), and those past their time or made under a grant that is not open now (`expired`). Read here alone, never
   * asking the offering computer.
   */
  offerState(ctx: HandlerContext, input: BotOfferApi['bots.remote.offerState']['params']): BotOfferApi['bots.remote.offerState']['result'] {
    if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
    const { node, botId } = this.offeringBot(input.botId)
    if (!Array.isArray(input.offerIds) || input.offerIds.length > MAX_OFFER_STATE_IDS || !input.offerIds.every(isOfferId))
      throw new DomainRpcError('invalid_params', `offerIds names up to ${MAX_OFFER_STATE_IDS} offers.`)
    const local = this.options.localBots?.()
    if (!local) return { recipients: [], delivered: {}, expired: [] }
    const delivered: BotOfferApi['bots.remote.offerState']['result']['delivered'] = {}
    const wanted = new Set(input.offerIds)
    for (const offerId of wanted) {
      const kept = local.offerKept(offeredRowId(node, botId, offerId))
      if (kept) delivered[offerId] = kept
    }
    const expired = this.offersIn(this.options.registry.chats.messages(node, botId))
      .filter((found) => wanted.has(found.card.offerId) && !delivered[found.card.offerId] && this.expired(node, botId, found))
      .map((found) => found.card.offerId)
    return { recipients: local.offerRecipients(), delivered, expired }
  }

  /** The offering bot a window names by its qualified id: a bot of another computer. */
  private offeringBot(qualified: unknown): { node: NodeId; botId: string } {
    const ref = parseQualifiedId(qualified)
    if (!ref || !isId('node', ref.node) || !isBotId(ref.id)) throw new DomainRpcError('invalid_params', 'botId is a bot of another computer.')
    if (ref.node === this.selfNode()) throw new DomainRpcError('invalid_params', 'That bot is on this computer. Use its own id.')
    return { node: ref.node as NodeId, botId: ref.id }
  }

  /** The offers of a bot's chat rows as its computer sent them here (`keptOfferOf`), with when each was made. */
  private offersIn(messages: unknown): FoundOffer[] {
    const found: FoundOffer[] = []
    for (const row of Array.isArray(messages) ? messages : []) {
      if (!isRecord(row) || row.author !== 'bot' || !Array.isArray(row.cards) || typeof row.at !== 'string') continue
      for (const card of row.cards) {
        const offer = isRecord(card) && (card as { type?: unknown }).type === 'offer' ? keptOfferOf(card) : undefined
        // A card naming a device is the bot's computer's own: never one this computer was sent.
        if (offer && offer.node === undefined) found.push({ card: offer, at: row.at })
      }
    }
    return found
  }

  /**
   * The offer `offerId` on row `messageId` of the bot's chat, as its computer sent it to this one: from the copy kept
   * here, else read from that computer (that row alone, by its `seq`). Its card as `keptOfferOf` takes it, or refused.
   */
  private async offerOf(node: NodeId, botId: string, messageId: string, seq: number, offerId: string): Promise<FoundOffer> {
    const find = (messages: unknown): FoundOffer | undefined => {
      const rows = (Array.isArray(messages) ? messages : []).filter((message) => isRecord(message) && message.id === messageId)
      return this.offersIn(rows).find((offer) => offer.card.offerId === offerId)
    }
    if (!this.options.registry.row(node, botId)) throw offerRefused('offer_unknown')
    const copied = find(this.options.registry.chats.messages(node, botId))
    if (copied) return copied
    if (!this.options.online(node)) throw offerRefused('offer_offline')
    let page: unknown
    try {
      page = await this.options.client.callBot(node, 'bots.chat.list', { botId, beforeSeq: seq + 1, limit: 1 }, { write: false, deadlineMs: 10_000 })
    } catch (error) {
      const code = error instanceof DomainRpcError ? error.code : (error as { code?: unknown } | null)?.code
      if (typeof code === 'string' && (isUnreachedCode(code) || code === 'deadline_exceeded' || code === 'cancelled')) throw offerRefused('offer_offline')
      throw offerRefused('offer_unknown')
    }
    const read = find(isRecord(page) ? page.messages : undefined)
    if (!read) throw offerRefused('offer_unknown')
    return read
  }

  /**
   * Messages a bot's chat stream brought into the copy here. Of the offers among them that are this computer's: one sent
   * here already, or expired, has its outcome told to the bot's computer if that computer still waits for it; one made
   * under the chat's open grant, naming one of its bots, is sent to that bot now, synchronously from the stream's
   * message to the commit.
   */
  private observed(node: NodeId, botId: string, messages: readonly RemoteBotMessage[]): void {
    const local = this.options.localBots?.()
    if (!local) return
    for (const found of this.offersIn(messages)) {
      const { card } = found
      if (!card.forYou) continue
      const kept = local.offerKept(offeredRowId(node, botId, card.offerId))
      if (kept) {
        this.tellOutcome(node, botId, card, 'delivered', kept.to.name)
        continue
      }
      if (this.expired(node, botId, found)) {
        this.tellOutcome(node, botId, card, 'expired')
        continue
      }
      const grant = this.grants.holds(node, botId, card.run)
      if (!grant) continue
      const to = grantRecipient(grant, card.to, (id) => local.offerRecipients().find((bot) => bot.botId === id)?.name)
      // Not one of the grant's bots by name: it waits for a Send, as any offer.
      if (!to) continue
      const key = `${node}\n${botId}\n${card.offerId}`
      // A Send of it is under way: that Send keeps it.
      if (this.offering.has(key)) continue
      this.offering.add(key)
      try {
        const done = this.commitOffer(node, botId, found, to)
        this.tellOutcome(node, botId, card, 'delivered', done.delivered.to.name)
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code
        // The hour's limit: it waits for a Send, and the bot's computer hears it could not go on its own now.
        if (code === 'too_many') this.tellOutcome(node, botId, card, 'busy')
      } finally {
        this.offering.delete(key)
      }
    }
  }

  /**
   * Tells the bot's computer what became of one of its offers made for this computer, when that computer waits to hear
   * it (the card says `queued` or `busy`) and it was not told it already. Never awaited by anything: a report that is
   * lost is told again the next time the offer comes into the copy here, and on its own a few times, further apart each
   * time (`OUTCOME_RETRY_MS`), for one that never does (a busy chat pushes it out of the next snapshot).
   */
  private tellOutcome(node: NodeId, botId: string, card: BotOfferCard, state: BotOfferOutcome, to?: string, attempt = 0): void {
    if (card.state !== 'queued' && card.state !== 'busy') return
    if (card.state === state) return
    const key = `${node}\n${botId}\n${card.offerId}`
    if (this.told.get(key) === state) return
    this.told.set(key, state)
    void this.options.client
      .callBot(node, 'bots.offers.outcome', { botId, offerId: card.offerId, state, ...(to ? { to } : {}) }, { write: false, deadlineMs: 10_000 })
      .catch(() => {
        if (this.told.get(key) !== state) return
        this.told.delete(key)
        if (this.closed || attempt + 1 >= OUTCOME_TRIES) return
        const timer = setTimeout(() => {
          this.retries.delete(timer)
          // Another outcome was told meanwhile (it expired after it was busy): that one stands.
          if (!this.closed && !this.told.has(key)) this.tellOutcome(node, botId, card, state, to, attempt + 1)
        }, OUTCOME_RETRY_MS * 4 ** attempt)
        timer.unref?.()
        this.retries.add(timer)
      })
  }

  /** A grant ended: the offers made under it that were not sent here are expired, and their computer is told. */
  private expireGrantOffers(grant: ChatGrant): void {
    if (!grant.runs.size) return
    const local = this.options.localBots?.()
    for (const found of this.offersIn(this.options.registry.chats.messages(grant.node, grant.botId))) {
      const { card } = found
      if (!card.forYou || !card.run || !grant.runs.has(card.run)) continue
      if (local?.offerKept(offeredRowId(grant.node, grant.botId, card.offerId))) continue
      this.tellOutcome(grant.node, grant.botId, card, 'expired')
    }
  }

  /** Each grant ends the moment Bridge goes off, its computer is blocked, can't be reached, or no longer lists the bot. */
  private checkGrants(): void {
    for (const grant of this.grants.all()) {
      const reason = this.grantEndReason(grant.node, grant.botId)
      if (reason) this.grants.end(grant.node, grant.botId, reason)
    }
  }

  /** Why the chat's grant can't stay open now, if it can't: the first of blocked, removed and offline that holds. */
  private grantEndReason(node: NodeId, botId: string): BotChatGrantEnd | undefined {
    if (!this.options.enabled() || this.options.blocked?.(node)) return 'blocked'
    if (!this.options.registry.row(node, botId)) return 'removed'
    if (!this.options.online(node)) return 'offline'
    return undefined
  }

  // -- Chat grants ("Allow for this chat", issue #2490 stage 2) ------------------------------------------------------

  /**
   * Opens a grant for the chat of `botId` (a bot of another computer) with `recipients`, bots of this computer: while it
   * is open, what that bot offers one of them in a turn this window's message started is sent here without a Send.
   * Only a person at a Mousse window that shows that chat now opens one, and only for bots here that take offered
   * messages. Refused, each with its code (`BOT_GRANT_REFUSALS`): the bot's computer is blocked, or does not list the
   * bot (`sender_blocked`), can't be reached (`grant_offline`) or takes no grants (`grant_unsupported`); another window
   * holds the chat's grant (`grant_elsewhere`); the window does not show the chat (`grant_not_shown`); no bot, too many,
   * or one that is gone or takes no offered messages (`grant_recipients`, `recipient_gone`, `recipient_closed`).
   */
  async grantOpen(ctx: HandlerContext, input: BotGrantApi['bots.remote.grantOpen']['params']): Promise<BotGrantApi['bots.remote.grantOpen']['result']> {
    if (ctx.connection?.clientType !== 'gui' || ctx.connection.bridgeCaller)
      throw new DomainRpcError('forbidden', 'Only a person at a Mousse window on this computer allows a chat.')
    const { node, botId } = this.offeringBot(input.botId)
    const window = ctx.connection.id
    const local = this.options.localBots?.()
    if (!local) throw new DomainRpcError('bots_unavailable', 'Bots are unavailable on this computer.')
    if (!Array.isArray(input.recipients) || !input.recipients.length || input.recipients.length > MAX_CHAT_GRANT_RECIPIENTS || !input.recipients.every(isBotId) || new Set(input.recipients).size !== input.recipients.length)
      throw grantRefused('grant_recipients')
    if (!this.options.enabled() || this.options.blocked?.(node) || !this.options.registry.row(node, botId)) throw grantRefused('sender_blocked')
    if (!this.options.online(node)) throw grantRefused('grant_offline')
    const held = this.grants.get(node, botId)
    if (held && held.window !== window) throw grantRefused('grant_elsewhere')
    if (!this.attached.shows(window, node, botId)) throw grantRefused('grant_not_shown')
    // An end that comes in while this waits (End access, pressed after Allow) wins: nothing opens after it.
    const ends = this.grants.ends(node, botId)
    if ((await this.sendVersion(node, 'bots.chat.send')) < BOT_GRANT_SEND_VERSION) throw grantRefused('grant_unsupported')
    // Its own hold on the chat's stream: the stream ending, or a new snapshot (a connection that dropped and came back,
    // either computer restarted), ends the grant. The window's stream is open, so nothing is waited for here.
    // Why it ended is read from what holds now (a block or a removal closes the stream first); a bot its computer
    // stopped offering here (`stream_unknown`) is removed; anything else is the connection.
    let grant: ChatGrant | undefined
    const end = (code?: string): void => {
      if (!grant || this.grants.get(node, botId) !== grant) return
      this.grants.end(node, botId, this.grantEndReason(node, botId) ?? (code === 'stream_unknown' || code === 'forbidden' ? 'removed' : 'offline'))
    }
    const stream = await this.options.registry.chats.open(node, botId, { snapshot: () => end(), restarted: () => end(), ended: (code) => end(code) })
    // Checked again after the wait, with nothing awaited from here to the grant: what changed meanwhile wins.
    try {
      if (this.grants.ends(node, botId) !== ends) {
        stream.close()
        return { grant: this.grantView(node, botId, window) }
      }
      if (!this.options.enabled() || this.options.blocked?.(node) || !this.options.registry.row(node, botId)) throw grantRefused('sender_blocked')
      if (!this.options.online(node)) throw grantRefused('grant_offline')
      const now = this.grants.get(node, botId)
      if (now && now.window !== window) throw grantRefused('grant_elsewhere')
      if (!this.attached.shows(window, node, botId)) throw grantRefused('grant_not_shown')
      for (const id of input.recipients) {
        const state = local.offerRecipientState(id)
        if (state === 'gone') throw grantRefused('recipient_gone')
        if (state === 'closed') throw grantRefused('recipient_closed')
      }
      grant = this.grants.start({ node, botId, window, recipients: input.recipients, stream })
    } catch (error) {
      stream.close()
      throw error
    }
    return { grant: this.grantView(node, botId, window) }
  }

  /** End access: the window that opened the chat's grant ends it. Another window shows it only (`grant_elsewhere`). */
  grantEnd(ctx: HandlerContext, input: BotGrantApi['bots.remote.grantEnd']['params']): BotGrantApi['bots.remote.grantEnd']['result'] {
    if (ctx.connection?.clientType !== 'gui' || ctx.connection.bridgeCaller)
      throw new DomainRpcError('forbidden', 'Only a person at a Mousse window on this computer ends access.')
    const { node, botId } = this.offeringBot(input.botId)
    const held = this.grants.get(node, botId)
    if (held && held.window !== ctx.connection.id) throw grantRefused('grant_elsewhere')
    if (held) this.grants.end(node, botId, 'ended')
    return { grant: this.grantView(node, botId, ctx.connection.id) }
  }

  /** The chat's grant as this window sees it; whether its computer takes grants is read from what it said (`net.info`). */
  async grantState(ctx: HandlerContext, input: BotGrantApi['bots.remote.grantState']['params']): Promise<BotGrantApi['bots.remote.grantState']['result']> {
    if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
    const { node, botId } = this.offeringBot(input.botId)
    const view = this.grantView(node, botId, ctx.connection.id)
    if (view.active || (await this.sendVersion(node, 'bots.chat.send')) >= BOT_GRANT_SEND_VERSION) return { grant: view }
    return { grant: { ...view, unsupported: true } }
  }

  private grantView(node: NodeId, botId: string, window: string | undefined) {
    const local = this.options.localBots?.()
    return this.grants.view(node, botId, window, (id) => {
      try {
        return local ? { botId: id, name: local.botName(id) } : undefined
      } catch {
        return undefined
      }
    })
  }

  /** Whether `node` says it offers `method` to other devices; false when it cannot say (an older computer). */
  private async offers(node: NodeId, method: string): Promise<boolean> {
    try {
      return (await this.options.client.botVersions(node))?.[method] !== undefined
    } catch {
      return false
    }
  }

  /** What the bot's computer is asked: its own bot id, and only the keys its row takes from another device. */
  private ownerParams(
    method: string,
    remote: NonNullable<BotMethodRow['remote']>,
    given: Record<string, unknown>,
    botId: string | undefined,
    /** Keys this router sets itself, after: never taken from a window, nor missing from it. */
    set: readonly string[] = []
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    const takes = new Set([...remote.required, ...(remote.optional ?? [])].filter((key) => !set.includes(key)))
    for (const [key, value] of Object.entries(given)) {
      if (value === undefined || key === 'node' || LOCAL_BINDING_KEYS.has(key)) continue
      if (!takes.has(key)) throw new DomainRpcError('invalid_params', `${method} does not take ${key} for a bot on another computer.`)
      out[key] = key === 'botId' ? botId : value
    }
    const missing = remote.required.find((key) => !set.includes(key) && out[key] === undefined)
    if (missing) throw new DomainRpcError('invalid_params', `${method} needs ${missing}.`)
    return out
  }

  /**
   * A message with files to a bot of another computer. To a computer that takes them with the message, they go as one
   * send (`RoutedClient.sendToBot`): their bytes on the bulk lane, then the message naming them, with one send id for
   * every attempt of the same message, so sending it again (Retry, or a reply that was lost) goes on from the bytes that
   * computer holds, or gets the message it already took. To an older computer each file goes up first, a part at a time
   * (`bots.stage`), then the message names them (`staged`); each part's request id comes from the message's, so sending
   * it again finds the parts already there. Files go one message at a time per computer, in a lane of their own: a bot
   * call never waits behind them.
   */
  private async sendWithFiles(node: NodeId, botId: string, owner: Record<string, unknown>, files: readonly BotChatAttachment[], lifetime?: AbortSignal): Promise<unknown> {
    const request = owner.clientRequestId
    if (typeof request !== 'string' || !request) throw new DomainRpcError('invalid_params', 'bots.chat.send needs clientRequestId.')
    const { client } = this.options
    const sends = await client.takesBotSends(node)
    // A file as large as one attached there, SVG included, to a computer that says it takes them (version 2 of the method
    // the files go by). Every computer that takes sends takes an SVG: it took one ahead of a message before sends came.
    const large = (await this.sendVersion(node, sends ? 'bots.send.open' : 'bots.stage')) >= BOT_LARGE_SEND_VERSION
    const taken = { limit: large ? REMOTE_BOT_LARGE_FILE_BYTES : REMOTE_BOT_FILE_BYTES, svg: sends || large }
    const sizes = await Promise.all(files.map((file) => sizeOf(file, this.computer(node), taken)))
    let raw: unknown
    if (sends) {
      const values = await Promise.all(files.map((file, index) => fileValue(file, sizes[index]!)))
      const release = await this.uploads.enter(node, lifetime)
      try {
        raw = await client.sendToBot(
          node,
          { botId, params: { ...owner, clientRequestId: request }, files: files.map((file, index) => ({ name: file.name, value: values[index]! })) },
          lifetime
        )
      } finally {
        release()
      }
    } else raw = await this.stageAndSend(node, botId, owner, request, files, sizes, lifetime)
    // The pictures just sent show from the files here, not read back from there; copied in the background, so the reply
    // never waits on the disk.
    const sent = (raw as { message?: { attachments?: Array<{ path?: unknown }> } } | null)?.message?.attachments
    sent?.forEach((copy, index) => {
      const file = files[index]
      if (file && typeof copy.path === 'string') void this.options.files?.seed(node, botId, copy.path, file.name, file.path).catch(() => undefined)
    })
    return readsByBotRule('bots.chat.send') ? qualifyBotResult(node, raw, this.here()) : raw
  }

  /** A message's files to a computer from before sends: each goes up ahead of it (`bots.stage`), then the message names them. */
  private async stageAndSend(
    node: NodeId,
    botId: string,
    owner: Record<string, unknown>,
    request: string,
    files: readonly BotChatAttachment[],
    sizes: readonly number[],
    lifetime?: AbortSignal
  ): Promise<unknown> {
    const send = async (round: string): Promise<unknown> => {
      const release = await this.uploads.enter(node, lifetime)
      const staged: string[] = []
      try {
        for (const [index, file] of files.entries()) staged.push(await this.stageFile(node, botId, file, sizes[index]!, `${request}|${index}${round}`, lifetime))
      } finally {
        release()
      }
      return this.options.client.callBot(node, 'bots.chat.send', { ...owner, staged }, {
        write: true,
        idem: request,
        ...(lifetime ? { signal: lifetime } : {})
      })
    }
    try {
      return await send('')
    } catch (error) {
      // The files sent before for this message are no longer held there (an hour went by, or that computer started
      // again): they go once more, as new parts. The message was refused before it ran, so its request id is still free.
      if (!(error instanceof DomainRpcError) || (error.details as { reason?: unknown } | undefined)?.reason !== 'stage_not_found') throw error
      return send(`|again-${Date.now()}`)
    }
  }

  /** One file, a part at a time; answers the id the bot's computer gave it. */
  private async stageFile(node: NodeId, botId: string, file: BotChatAttachment, size: number, key: string, signal?: AbortSignal): Promise<string> {
    const handle = await open(file.path, 'r').catch(() => {
      throw new DomainRpcError('bot_attachment_refused', `${file.name} is no longer there.`)
    })
    try {
      let stage: string | undefined
      let offset = 0
      for (let part = 0; offset < size || part === 0; part += 1) {
        const bytes = Buffer.alloc(Math.min(BOT_STAGE_PART_BYTES, size - offset))
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset)
        if (bytesRead !== bytes.length) throw new DomainRpcError('bot_attachment_refused', `${file.name} changed while it was sent. Send it again.`)
        // The same message sends the same parts under the same ids: a retry finds what already arrived.
        const id = `stg-${createHash('sha256').update(`${key}|${part}`).digest('hex').slice(0, 40)}`
        const reply = (await this.options.client.callBot(node, 'bots.stage', {
          botId,
          clientRequestId: id,
          offset,
          dataB64: bytes.toString('base64'),
          ...(stage === undefined ? { name: file.name, size } : { stage })
        }, { write: true, idem: id, ...(signal ? { signal } : {}) })) as { stage?: unknown; received?: unknown } | null
        if (!isBotStageId(reply?.stage) || reply.received !== offset + bytes.length) throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable reply.')
        stage = reply.stage
        offset += bytes.length
      }
      return stage!
    } finally {
      await handle.close()
    }
  }

  /**
   * A file of a bot of another computer, for a window to show: its copy here, read from the bot's files folder there
   * when there is none or it changed (`RemoteBotFiles`). Only a window asks; a computer away answers with the copy.
   */
  async file(ctx: HandlerContext, botId: string, path: string, hash?: string, width?: number, messageId?: string): Promise<RemoteBotFile> {
    if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
    const ref = parseQualifiedId(botId)
    if (!ref) throw new DomainRpcError('invalid_params', 'That bot is on this computer. Open its file there.')
    const node = ref.node as NodeId
    if (!this.options.registry.row(node, ref.id)) throw new DomainRpcError('bot_not_found', 'This bot is gone.', { botId })
    if (!this.options.files) throw computerOffline(this.computer(node))
    try {
      return await this.options.files.fetch(node, ref.id, path, ctx.connection.lifetime, hash, width, messageId)
    } catch (error) {
      // A picture a message shows outside the bot's files folder, from a computer that reads only that folder: it says
      // the file is not there. An update there shows it here.
      if (isShownFileRef(path) && (await this.takesShownPictures(node)) === false) {
        const computer = this.computer(node)
        throw new DomainRpcError('computer_outdated', `Update Mousse on ${computer.name} to show this picture here.`, { node: computer.node, name: computer.name })
      }
      // Too large for a computer that reads at most 25 MiB to another device: an update there opens it here.
      if (error instanceof DomainRpcError && error.code === 'too_large' && (await this.sendVersion(node, 'bots.chat.file')) < BOT_LARGE_FILE_VERSION) {
        const computer = this.computer(node)
        throw new DomainRpcError(
          'too_large',
          `This file is larger than ${REMOTE_BOT_FILE_BYTES / MB} MB. Update Mousse on ${computer.name} to open files up to ${REMOTE_BOT_LARGE_FILE_BYTES / MB} MB here.`,
          { node: computer.node, name: computer.name, reason: 'computer_outdated' }
        )
      }
      if (error instanceof DomainRpcError) throw error
      throw new DomainRpcError('file_unavailable', 'This file can’t be shown here.')
    }
  }

  /**
   * One folder of the files folder of a bot of another computer, for its side panel's Files: read there with
   * `bots.files.list`, which that computer answers only inside the folder of the bot named, and only while it lets this
   * computer reach that bot (a bot it does not is answered as one that is not there). What it answers is kept to plain
   * entries (`cleanBotFolderListing`) and never stored here. A computer from before the method is asked to update.
   */
  async folder(ctx: HandlerContext, botId: string, path: string): Promise<BotFolderListing> {
    if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
    const ref = parseQualifiedId(botId)
    if (!ref) throw new DomainRpcError('invalid_params', 'That bot is on this computer. Open its files there.')
    const node = ref.node as NodeId
    if (!this.options.enabled()) throw computerOffline(this.computer(node))
    if (!this.options.registry.row(node, ref.id)) throw new DomainRpcError('bot_not_found', 'This bot is gone.', { botId })
    const computer = this.computer(node)
    let versions: Record<string, number> | undefined
    try {
      versions = await this.options.client.botVersions(node)
    } catch (error) {
      // Not reached on the way (offline, slow, cut off): said as the call itself would be, so a window keeps what it read.
      throw translateNetError(error, computer, BOT_FOLDER_METHOD) ?? error
    }
    if (versions?.[BOT_FOLDER_METHOD] === undefined)
      throw new DomainRpcError('computer_outdated', `Update Mousse on ${computer.name} to browse this bot’s files here.`, { node: computer.node, name: computer.name, method: BOT_FOLDER_METHOD })
    const signal = ctx.connection?.lifetime
    const raw = await this.options.client.callBot(node, BOT_FOLDER_METHOD, { botId: ref.id, ...(path ? { path } : {}) }, { write: false, ...(signal ? { signal } : {}) })
    return cleanBotFolderListing(raw)
  }

  private remoteBrowserTarget(ctx: HandlerContext, botId: string): { node: NodeId; rawBotId: string; computer: ComputerRef } {
    if (ctx.connection?.clientType !== 'gui' || ctx.connection.bridgeCaller)
      throw new DomainRpcError('forbidden', 'Only a Mousse window can use another computer’s bot browser.')
    const ref = parseQualifiedId(botId)
    if (!ref) throw new DomainRpcError('invalid_params', 'That bot is on this computer. Open its browser there.')
    const node = ref.node as NodeId
    if (node === this.selfNode())
      throw new DomainRpcError('invalid_params', 'That bot is on this computer. Use its own id.')
    const computer = this.computer(node)
    if (!this.options.enabled()) throw computerOffline(computer)
    if (!this.options.registry.row(node, ref.id)) throw new DomainRpcError('bot_not_found', 'This bot is gone.', { botId })
    return { node, rawBotId: ref.id, computer }
  }

  private async ensureRemoteBrowserMethod(node: NodeId, computer: ComputerRef, method: string): Promise<void> {
    let versions: Record<string, number> | undefined
    try {
      versions = await this.options.client.botVersions(node)
    } catch (error) {
      throw translateNetError(error, computer, method) ?? error
    }
    if (versions?.[method] === undefined) {
      throw new DomainRpcError('computer_outdated', `Update Mousse on ${computer.name} to use this bot’s browser here.`, {
        node: computer.node,
        name: computer.name,
        method
      })
    }
  }

  /**
   * One fresh picture of a remote bot's browser (`bots.browser.view`). Reassembles ordered progress chunks strictly
   * and verifies count/size/type/id. Sends at most once (no busy retry, no reconnect retry) and never stores frames.
   */
  async browserView(ctx: HandlerContext, botId: string, tabId?: string): Promise<RemoteBotBrowserViewResult> {
    const { node, rawBotId, computer } = this.remoteBrowserTarget(ctx, botId)
    if (tabId !== undefined && !isRemoteBrowserTabId(tabId))
      throw new DomainRpcError('invalid_params', 'tabId is not a valid browser tab.')
    await this.ensureRemoteBrowserMethod(node, computer, BOT_BROWSER_VIEW_METHOD)
    const assembler = createRemoteBrowserFrameAssembler()
    const badChunk = new AbortController()
    let progressFailed = false
    const callerSignal = ctx.connection?.lifetime
    const signal = callerSignal ? AbortSignal.any([callerSignal, badChunk.signal]) : badChunk.signal
    try {
      const raw = await this.options.client.callBot(
        node,
        BOT_BROWSER_VIEW_METHOD,
        { botId: rawBotId, ...(tabId !== undefined ? { tabId } : {}) },
        {
          write: false,
          noRetry: true,
          deadlineMs: REMOTE_BROWSER_DEADLINE_MS,
          signal,
          onProgress: (chunk) => {
            if (!assembler.push(chunk)) {
              progressFailed = true
              badChunk.abort()
            }
          }
        }
      )
      if (progressFailed) throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable browser frame.')
      const view = assembler.finish(raw, tabId)
      if (!view) throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable browser frame.')
      return view
    } catch (error) {
      if (progressFailed) throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable browser frame.')
      throw error
    } finally {
      assembler.clear()
    }
  }

  /**
   * Ephemeral take/release/input on a remote bot's browser (`bots.browser.control`).
   * Sent at most once with no idempotency key, no busy retry, and no reconnect retry.
   */
  async browserControl(ctx: HandlerContext, params: RemoteBotBrowserControlParams): Promise<RemoteBotBrowserControl> {
    const { node, rawBotId, computer } = this.remoteBrowserTarget(ctx, params.botId)
    const action = parseRemoteBrowserControlAction(params)
    if (!action) throw new DomainRpcError('invalid_params', 'Invalid browser control action.')
    await this.ensureRemoteBrowserMethod(node, computer, BOT_BROWSER_CONTROL_METHOD)
    const signal = ctx.connection?.lifetime
    const raw = await this.options.client.callBot(
      node,
      BOT_BROWSER_CONTROL_METHOD,
      {
        botId: rawBotId,
        tabId: action.tabId,
        epoch: action.epoch,
        documentVersion: action.documentVersion,
        op: action.op,
        ...(action.op === 'input' ? { input: action.input } : {}),
        ...(action.op === 'resume' ? { requestId: action.requestId } : {})
      },
      {
        write: false,
        noRetry: true,
        deadlineMs: REMOTE_BROWSER_DEADLINE_MS,
        ...(signal ? { signal } : {})
      }
    )
    const control = parseRemoteBrowserControl(raw)
    if (!control) throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable browser control reply.')
    return control
  }

  /**
   * A picture from the web a message of a bot of another computer shows, for a window: its copy here by the content hash
   * the message gives (`RemoteBotFiles.fetchWeb`), or read from the bot's computer, which checks the message shows it.
   */
  async webPicture(ctx: HandlerContext, botId: string, messageId: string, src: string, hash?: string, width?: number): Promise<RemoteBotFile> {
    if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
    const ref = parseQualifiedId(botId)
    if (!ref) throw new DomainRpcError('invalid_params', 'That bot is on this computer. Open its picture there.')
    const node = ref.node as NodeId
    if (!this.options.registry.row(node, ref.id)) throw new DomainRpcError('bot_not_found', 'This bot is gone.', { botId })
    if (!this.options.files) throw computerOffline(this.computer(node))
    try {
      return await this.options.files.fetchWeb(node, ref.id, messageId, src, hash, ctx.connection.lifetime, width)
    } catch (error) {
      if (error instanceof DomainRpcError) throw error
      throw new DomainRpcError('file_unavailable', 'This picture can’t be shown here.')
    }
  }

  /** A bot of another computer that this computer lists, named by a window: its computer and its own id there. */
  private listedBot(ctx: HandlerContext, botId: string): { node: NodeId; id: string } {
    if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
    const ref = parseQualifiedId(botId)
    if (!ref) throw new DomainRpcError('invalid_params', 'That bot is on this computer. Open its applet there.')
    const node = ref.node as NodeId
    if (!this.options.registry.row(node, ref.id)) throw new DomainRpcError('bot_not_found', 'This bot is gone.', { botId })
    return { node, id: ref.id }
  }

  /**
   * An applet a message of a bot of another computer shows, for a window to run: read from that computer
   * (`RemoteBotApplets`), which checks the message is that bot's and shows that applet at that revision; while it is
   * away, the copy kept here, read-only. Only a window asks.
   */
  async applet(ctx: HandlerContext, botId: string, ids: RemoteAppletIds): Promise<RemoteAppletOpened> {
    const { node, id } = this.listedBot(ctx, botId)
    // With networking off here, the copy kept here still opens, read-only (as a file of the chat does).
    if (!this.options.applets) throw computerOffline(this.computer(node))
    return this.options.applets.open(node, id, ids, ctx.connection?.lifetime)
  }

  /**
   * Saves an applet's state on its bot's computer, which owns it. Refused at once while that computer can't be reached
   * (the call's status gate).
   */
  async appletSave(ctx: HandlerContext, botId: string, ids: RemoteAppletIds, state: unknown): Promise<{ saved: true }> {
    const { node, id } = this.listedBot(ctx, botId)
    if (!this.options.applets || !this.options.enabled()) throw computerOffline(this.computer(node))
    await this.options.applets.save(node, id, ids, state)
    return { saved: true }
  }

  /** A bot's chat: from its computer, or from the copy here if that computer does not answer within a few seconds. */
  private async chatList(node: NodeId, botId: string, owner: Record<string, unknown>, lifetime?: AbortSignal): Promise<unknown> {
    const wait = AbortSignal.timeout(this.options.readWaitMs ?? READ_WAIT_MS)
    try {
      const raw = await this.options.client.callBot(node, 'bots.chat.list', owner, {
        write: false,
        signal: lifetime ? AbortSignal.any([lifetime, wait]) : wait
      })
      return readsByBotRule('bots.chat.list') ? qualifyBotResult(node, raw, this.here()) : raw
    } catch (error) {
      const code = error instanceof DomainRpcError ? error.code : undefined
      const away = isUnreachedCode(code) || code === 'deadline_exceeded' || (code === 'cancelled' && wait.aborted)
      const copy = away && !lifetime?.aborted ? this.fromCopy(node, botId, owner) : undefined
      if (copy) return copy
      throw error
    }
  }

  /** The chat as last copied here, marked `stale`; undefined for a bot this computer does not list. */
  private fromCopy(node: NodeId, botId: string, owner: Record<string, unknown>): Record<string, unknown> | undefined {
    if (!this.options.registry.row(node, botId)) return undefined
    let messages: RemoteBotMessage[] = this.options.registry.chats.messages(node, botId)
    if (typeof owner.beforeSeq === 'number') messages = messages.filter((message) => message.seq < (owner.beforeSeq as number))
    if (typeof owner.limit === 'number') messages = messages.slice(-owner.limit)
    return { messages: readsByBotRule('bots.chat.list') ? qualifyBotResult(node, messages, this.here()) : messages, stale: true }
  }

  async focus(ctx: HandlerContext, botId: string, focused: boolean): Promise<{ routed: boolean; focused: boolean }> {
    const ref = parseQualifiedId(botId)
    if (!ref || !this.options.enabled()) return { routed: false, focused: false }
    if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
    if (ref.node === this.selfNode()) throw new DomainRpcError('invalid_params', 'That bot is on this computer. Use its own id.')
    const lease = ctx.connection.id
    const node = ref.node as NodeId
    if (!focused) {
      // Leaving the chat in the window that allowed it ends its grant.
      if (this.grants.get(node, ref.id)?.window === lease) this.grants.end(node, ref.id, 'left')
      this.attached.unfocus(lease, node, ref.id)
      return { routed: true, focused: false }
    }
    // The lease ends with the window's binding: a window that closes or switches profile lets go of what it showed.
    const lifetime = ctx.connection.lifetime
    if (lifetime) {
      if (lifetime.aborted) return { routed: true, focused: false }
      if (!this.watched.has(lifetime)) {
        this.watched.add(lifetime)
        lifetime.addEventListener('abort', () => this.attached.dropLeases(lease), { once: true })
      }
    }
    await this.attached.focus(lease, node, ref.id)
    return { routed: true, focused: true }
  }

  /** How this computer names the computers a bot's computer names (`qualifyBotResult`). */
  private here(): BotIdsHere {
    const computerOf = this.options.computerOf
    return {
      self: this.selfNode(),
      ...(computerOf ? { computerOf: (key: string) => { try { return computerOf(key) } catch { return undefined } } } : {})
    }
  }

  private selfNode(): string | undefined {
    try {
      return this.options.self()
    } catch {
      return undefined
    }
  }

  close(): void {
    this.closed = true
    this.offClosed?.()
    for (const off of this.offGrantWatch.splice(0)) off()
    for (const timer of this.retries) clearTimeout(timer)
    this.retries.clear()
    this.grants.close()
    this.attached.close()
  }
}

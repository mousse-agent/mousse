import { createHash } from 'node:crypto'
import { accessPresetOf } from '../../../shared/net/accessPresets'
import { isLocalOnlyThread } from '../../../shared/threadLineage'
import { otherComputersSee } from '../../data/localOnlyThreads'
import { isAbsolute, win32 } from 'node:path'
import { NetError, isBlobId, isId, type BlobId, type NodeId, type RpcArtifactRef } from '../../../shared/net'
import { busyError, logBusy } from '../../../shared/net/busy'
import type { NodeCapability } from '../../../shared/net'
import {
  ROUTED_AGENT_BOT_KEY,
  ROUTED_DISPLAY_ONLY_KEYS,
  ROUTED_SECRET_KEYS,
  ROUTED_AGENT_CHAIN_KEY,
  ROUTED_AGENT_KEY,
  ROUTED_SEND_PERSON_KEYS,
  routedKeyForbidden,
  ROUTED_INBOX_ID_KEYS,
  ROUTED_JOB_ID_KEYS,
  ROUTED_LARGE_READS,
  ROUTED_LARGE_READS_PER_CALLER,
  ROUTED_LEDGER_RESULT_MAX_BYTES,
  ROUTED_LOCAL_LIST_FIELDS,
  ROUTED_PTY_INPUT_MAX_CHARS,
  ROUTED_PTY_MAX_COLS,
  ROUTED_PTY_MAX_ROWS,
  ROUTED_QUEUE_LIST_FIELD,
  ROUTED_METHODS,
  ROUTED_REPLY_MAX_BYTES,
  ROUTED_SNAPSHOT_MESSAGE_BYTES,
  ROUTED_STAGED_KEY,
  ROUTED_STAGED_MAX_PER_CALL,
  ROUTED_STAGE_ITEM_BYTES,
  ROUTED_STAGE_PART_BYTES,
  ROUTED_STREAM_KINDS,
  ROUTED_TRANSPORT_METHODS,
  isSendId,
  isStageId,
  routedNetMethod,
  type RoutedPage,
  type RoutedPagedReply,
  type RoutedReply,
  type RoutedRefusal,
  type RoutedRow,
  type RoutedStreamKind,
  type RoutedStreamOpened
} from '../../../shared/bridge/routed'
import { WORKFLOW_RUN_CAPABILITY } from '../../../shared/workflowRunPlatform'
import { isProjectShellAgentId } from '../../../shared/types'
import { choosesProgram, withHiddenLaunchSettings, type ProviderEventRelay } from './providerEvents'
import {
  AppError,
  errorDiagnostic,
  knownAppError,
  normalizeAppError,
  serializeAppError
} from '../../../shared/errors'
import type { ProtocolConnectionEventType } from '../../protocol/types'
import { GIT_OPERATIONS_CAPABILITY } from '../../protocol/types'
import { DomainRpcError, type DomainConnectionContext } from '../../protocol/domainRegistry'
import { dispatchMethod, type HandlerContext } from '../../protocol/handlers'
import { resolveThreadProjectPath } from '../../data/resolveActiveProjectPath'
import { CommandRejection } from '../../run/db/RunStoreError'
import { QueueConflictError, QueueValidationError } from '../../queue/ThreadMessageQueue'
import type { MmsProfileServices } from '../../MmsProfileServices'
import type { Clock, RpcContext, RpcDispatcher, RpcMethod } from '../../net/contracts'
import { systemClock } from '../../net/clock'
import type { SqliteBridgeAudit } from '../../net/store/audit'
import type { SqliteNodePolicy } from '../../net/store/nodePolicy'
import { MmsRemoteBackend, withImageBudget, withoutImageData } from '../remote/MmsBackend'
import type { BridgeOrdinaryMethod } from '../remote/capabilities'
import { mmsJson } from '../remote/jsonOutput'
import { newestMessages } from '../../protocol/transcriptPaging'
import { jobSharedWithComputers, privateThreadOf } from '../../automations/sharedAutomations'
import { ReplyPages } from './pages'
import { cleanUpBlockedDevice } from './blockCleanup'
import type { RoutedStaging } from './staging'
import { RoutedTerminals, type TerminalClaim } from './terminals'
import { withHiddenBots } from '../remote/botReach'
import { withLegacySettledAtIn } from '../../../shared/archivedAt'
import { parseRoutedAgentBot, parseRoutedAgentMark, RemoteAgentCalls, type RemoteAgentCall } from './remoteAgent'
import { DevicesHost, devicesHostPorts } from './devicesHost'
import { isBotId } from '../../bots/definitions/BotDefinitionStore'
import { botTerminalOwner } from '../../../shared/bots/personal/terminal'
import { asDomainError, holdRequest, isHoldId, isWatchId, isRequestId, sentInputs, threadTabRequest } from '../../browser/viewer/watchedParams'
import type { RemoteThreadBrowsers } from '../remote/RemoteThreadBrowsers'
import { checkSentThreadFiles, checkThreadFiles, keepSentThreadFiles, keepThreadFiles, withAttachedFiles, type KeptThreadFiles, type SentThreadFile } from './threadFiles'
import { ROUTED_FILES_KEY, ROUTED_SENT_FILES_KEY, THREAD_FILES_MAX, THREAD_SENT_FILE_BYTES } from '../../../shared/bridge/threadFiles'

/** The routed rows that take files sent raw with the message (`sentFiles`): their sends may hold those files too. */
const SENT_FILES_METHODS: ReadonlySet<string> = new Set(['orchestrator.send', 'queue.enqueue'])

/** Ids are text of this length at most, as in the protocol handlers. */
const ID_MAX = 256

/** The private streams a computer can open on this one. Implemented by the Bridge profile service. */
export interface RoutedStreamsPort {
  /**
   * Opens (or reopens) the stream `caller` reads and nobody else may. A thread stream may first read its transcript off
   * the event loop; `stillAllowed` then runs again before the stream opens, and throws when the caller no longer may.
   */
  open(
    caller: NodeId,
    request: RoutedStreamRequest,
    stillAllowed?: () => void
  ): RoutedStreamOpened | Promise<RoutedStreamOpened>
  /** Stops serving the stream `caller` opened, which it no longer reads. Its records stay; it can open it again. */
  close(caller: NodeId, request: RoutedStreamRequest): void
  /** Where the stream `caller` holds open for `threadId` is now, if it holds one. */
  head(caller: NodeId, threadId: string): { stream: string; epoch: number; seq: number } | undefined
}

/** A stream a computer asks for: a thread's, or a terminal of a thread (`threadId`) or of a bot (`botId`). */
export interface RoutedStreamRequest {
  kind: RoutedStreamKind
  threadId?: string
  botId?: string
  ptyId?: string
}

export interface OwnerRoutesOptions {
  services: MmsProfileServices
  /**
   * `authorizedMethod` checks a caller again as a call is checked when it arrives (the delegation current, the grant,
   * the device not blocked); a stream that opens after a read off the event loop is checked with it once more.
   */
  rpc: RpcDispatcher & { authorizedMethod(name: string, caller: RpcContext['caller']): unknown }
  /** What this computer lets each device do here. */
  policy: Pick<SqliteNodePolicy, 'get' | 'list' | 'onChange'>
  audit: Pick<SqliteBridgeAudit, 'record' | 'countRead' | 'has'>
  /** Keeps a call owned by the profile, so it drains when the profile closes. */
  track<T>(work: Promise<T>): Promise<T>
  /**
   * Delivers a connection event (a Git action's progress) to the window of the calling computer that
   * started it. Absent until the caller's private channel exists; then a routed Git action runs
   * without progress, and the call's own reply still carries the outcome.
   */
  connectionEvent?: (
    caller: { node: NodeId },
    type: ProtocolConnectionEventType,
    data: unknown,
    signal?: AbortSignal
  ) => Promise<void>
  clock?: Pick<Clock, 'now'>
  /** Where a read too large for one reply waits to be fetched in pages. */
  pages?: ReplyPages
  /** Large values sent ahead of a call. Without it a call cannot stage, and `routed.stage` is not offered. */
  staging?: RoutedStaging
  /** Private streams. Without them `routed.stream.open` is not offered. */
  streams?: RoutedStreamsPort
  /** Whether a session with `node` is open now: a device that has been away too long has its terminals ended. */
  connected?: (node: NodeId) => boolean
  /** The name this computer knows a device by. */
  deviceName?: (node: NodeId) => string
  /**
   * The first terminal a device ever opens here. Where a window of this computer can show a desktop
   * notification it does (the daemon sends the event); a computer with no window has the audit row only.
   */
  onFirstTerminal?: (info: { node: NodeId; name: string; threadId?: string }) => void
  /**
   * The first time a device changes something on a thread here: a desktop notice for the owner, who is told
   * what that computer can now do and where to limit it. Written to the audit too (`thread.first_use`).
   */
  onFirstUse?: (info: { node: NodeId; name: string; threadId?: string }) => void
  /**
   * Settings → Providers of this computer from another one: checks a call that names an operation, and learns of
   * each providers call that went through (`ProviderEventRelay`).
   */
  providerEvents?: Pick<ProviderEventRelay, 'admit' | 'called' | 'read'>
  /**
   * The first folder a device registers as a project here (`projects.open`): a desktop notice for the owner, and a
   * row of its own in the audit (`project.first_open`). It stands in for the first-use notice when both are due.
   */
  onFirstProject?: (info: { node: NodeId; name: string; projectName?: string }) => void
  /** Settings → Devices of this computer for another one (`devices.*`); made from `services` and `policy` without it. */
  devices?: DevicesHost
  /** How long a device may be away before its terminals end, and how often that is looked at (tests shorten them). */
  terminalAwayMs?: number
  terminalSweepMs?: number
  /** The threads' browsers as other computers watch and use them (`browser.view.*`); without it those rows are refused. */
  threadBrowsers?: Pick<RemoteThreadBrowsers, 'view' | 'hold' | 'send' | 'tab' | 'checkFiles' | 'chooseFiles'> & Partial<Pick<RemoteThreadBrowsers, 'resume'>>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= ID_MAX && !value.includes('\0')

/** A transport call takes exactly its keys: the object, no key the method does not name, and every key it requires. */
function exactKeys(
  method: string,
  keys: readonly string[],
  value: unknown
): Record<string, unknown> {
  if (!isPlainObject(value)) throw new NetError('bad_request', 'A routed call takes an object.')
  for (const key of Object.keys(value))
    if (!keys.includes(key) || key === '__proto__' || key === 'constructor')
      throw new NetError('bad_request', `routed.${method} does not take ${key}.`)
  const required = (ROUTED_TRANSPORT_METHODS[method]?.required ?? []) as readonly string[]
  for (const key of required)
    if (value[key] === undefined)
      throw new NetError('bad_request', `routed.${method} needs ${key}.`)
  return value
}

/** A part as base64: `ROUTED_STAGE_PART_BYTES` of bytes, rounded up to whole groups of four. */
const STAGE_PART_B64 = Math.ceil(ROUTED_STAGE_PART_BYTES / 3) * 4
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

/**
 * One part of `routed.stage.part`: an offset and bytes, never more than one part's worth. The first part names the
 * value's size and digest and no id; each later one names the id the first was given, and no size or digest.
 */
function validateStagePart(params: unknown): { offset: number; dataB64: string; size?: number; blob?: BlobId; stage?: string } {
  const value = exactKeys('stage.part', ROUTED_TRANSPORT_METHODS['stage.part'].keys, params)
  const { offset, dataB64, size, blob, stage } = value
  const whole = (n: unknown, min: number, max: number): n is number => Number.isSafeInteger(n) && (n as number) >= min && (n as number) <= max
  const ok = (test: boolean): void => {
    if (!test) throw new NetError('bad_request')
  }
  ok(whole(offset, 0, ROUTED_STAGE_ITEM_BYTES))
  ok(typeof dataB64 === 'string' && dataB64.length > 0 && dataB64.length <= STAGE_PART_B64 && dataB64.length % 4 === 0 && BASE64.test(dataB64))
  if (stage === undefined) {
    ok(offset === 0 && whole(size, 1, ROUTED_STAGE_ITEM_BYTES) && isBlobId(blob))
    return { offset: offset as number, dataB64: dataB64 as string, size: size as number, blob: blob as BlobId }
  }
  ok(isStageId(stage) && size === undefined && blob === undefined)
  return { offset: offset as number, dataB64: dataB64 as string, stage: stage as string }
}

/** `routed.stage.open`: the size and digest of a value about to be sent a part at a time. */
function validateStageOpen(params: unknown): { size: number; blob: BlobId } {
  const { size, blob } = exactKeys('stage.open', ROUTED_TRANSPORT_METHODS['stage.open'].keys, params)
  if (!Number.isSafeInteger(size) || (size as number) < 1 || (size as number) > ROUTED_STAGE_ITEM_BYTES || !isBlobId(blob))
    throw new NetError('bad_request')
  return { size: size as number, blob }
}

/**
 * `routed.send.open`: a send's id, the routed method whose call will name its values (one whose row stages values), and
 * each value's size and digest, in order: at least one, never more than a call may stage. A value over what this
 * computer takes is not refused here but by the staging, as `stage_too_large` with the limit in its words.
 */
export function validateSendOpen(params: unknown): { send: string; method: string; items: Array<{ size: number; blob: BlobId }> } {
  const { send, method, items } = exactKeys('send.open', ROUTED_TRANSPORT_METHODS['send.open'].keys, params)
  if (
    !isSendId(send) ||
    typeof method !== 'string' ||
    !Object.hasOwn(ROUTED_METHODS, method) ||
    !ROUTED_METHODS[method]!.stageable?.length ||
    !Array.isArray(items) ||
    items.length < 1 ||
    // A message's files sent raw with it are values of its send too.
    items.length > ROUTED_STAGED_MAX_PER_CALL + (SENT_FILES_METHODS.has(method) ? THREAD_FILES_MAX : 0)
  )
    throw new NetError('bad_request')
  return {
    send,
    method,
    items: items.map((item: unknown) => {
      const { size, blob } = isPlainObject(item) && Object.keys(item).sort().join() === 'blob,size' ? item : ({} as Record<string, unknown>)
      if (!Number.isSafeInteger(size) || (size as number) < 1 || !isBlobId(blob))
        throw new NetError('bad_request')
      return { size: size as number, blob }
    })
  }
}

/** A path given as a path of the caller's own disk, which a routed call never takes (only `projects.open` names one). */
function looksAbsolute(path: string): boolean {
  return (
    isAbsolute(path) ||
    win32.isAbsolute(path) ||
    /^[a-zA-Z]:/.test(path) ||
    path.startsWith('\\\\') ||
    path.startsWith('//')
  )
}

/**
 * Checks a routed call's params against its row before it is admitted: exactly the row's keys (many
 * handlers ignore extra keys, so the owner does not rely on them), the keys no routed call may carry,
 * the ids the row's target needs, and no absolute path.
 */
export function validateRoutedParams(
  method: string,
  row: RoutedRow,
  value: unknown
): Record<string, unknown> {
  if (!isPlainObject(value)) throw new NetError('bad_request', 'A routed call takes an object.')
  for (const key of Object.keys(value)) {
    if (routedKeyForbidden(row, key) || !row.keys.includes(key))
      throw new NetError('bad_request', `${method} does not take ${key}.`)
    if (key === '__proto__' || key === 'constructor' || key === 'prototype')
      throw new NetError('bad_request')
  }
  const staged = value[ROUTED_STAGED_KEY]
  if (staged !== undefined) {
    // A value is either in the call or staged for it, never both, and only the values the row names may be staged.
    if (
      !isPlainObject(staged) ||
      !Object.keys(staged).length ||
      Object.keys(staged).length > ROUTED_STAGED_MAX_PER_CALL
    )
      throw new NetError(
        'bad_request',
        `${ROUTED_STAGED_KEY} names the values staged for the call.`
      )
    for (const [key, id] of Object.entries(staged))
      if (!row.stageable?.includes(key) || value[key] !== undefined || !isStageId(id))
        throw new NetError('bad_request', `${method} cannot stage ${key}.`)
  }
  for (const key of row.required ?? [])
    if (value[key] === undefined && !(isPlainObject(staged) && Object.hasOwn(staged, key)))
      throw new NetError('bad_request', `${method} needs ${key}.`)
  // The agent mark's shape is checked with the call's, before the ledger: a malformed mark is a bad request, never a
  // call whose outcome is unknown.
  if (value[ROUTED_AGENT_KEY] !== undefined) parseRoutedAgentMark(value[ROUTED_AGENT_KEY])
  // The bot behind an agent's message comes only with the mark: a person's call never names one.
  if (value[ROUTED_AGENT_BOT_KEY] !== undefined) {
    if (value[ROUTED_AGENT_KEY] === undefined) throw new NetError('bad_request', `${ROUTED_AGENT_BOT_KEY} comes only with ${ROUTED_AGENT_KEY}.`)
    parseRoutedAgentBot(value[ROUTED_AGENT_BOT_KEY])
  }
  // So does the sender's chain, which only lets an agent's message be held there instead of refused.
  if (value[ROUTED_AGENT_CHAIN_KEY] !== undefined && value[ROUTED_AGENT_KEY] === undefined)
    throw new NetError('bad_request', `${ROUTED_AGENT_CHAIN_KEY} comes only with ${ROUTED_AGENT_KEY}.`)
  // A person's Steer and a voice chat's message come from a window: an agent's message never carries them.
  if ((method === 'orchestrator.send' || method === 'queue.enqueue' || method === 'orchestrator.steer') && value[ROUTED_AGENT_KEY] !== undefined) {
    const personal = ROUTED_SEND_PERSON_KEYS.find((key) => value[key] !== undefined)
    if (personal) throw new NetError('bad_request', `${personal} never comes with ${ROUTED_AGENT_KEY}.`)
  }
  const threadKey = row.threadIds?.[0] ?? 'threadId'
  switch (row.target) {
    case 'thread':
      if (!text(value[threadKey]))
        throw new NetError('bad_request', `${method} needs ${threadKey}.`)
      break
    case 'project':
      if (!text(value.projectId)) throw new NetError('bad_request', `${method} needs projectId.`)
      break
    case 'folder': {
      // A thread or a project, never both and never neither: there is no home folder to fall back to.
      const thread = value.threadId !== undefined,
        project = value.projectId !== undefined
      if (thread === project)
        throw new NetError('bad_request', `${method} needs a threadId or a projectId.`)
      if (thread ? !text(value.threadId) : !text(value.projectId)) throw new NetError('bad_request')
      break
    }
    case 'computer':
      break
    // A bot's id is a name, never a path: it is the last part of the folder the owner opens (`bots/files/<botId>`).
    case 'bot':
      if (!isBotId(value.botId)) throw new NetError('bad_request', `${method} needs a bot's id.`)
      break
  }
  for (const key of [
    'threadId',
    'projectId',
    'originThreadId',
    'sourceThreadId',
    'forkThreadId',
    'runId',
    'ptyId'
  ])
    if (value[key] !== undefined && !text(value[key]))
      throw new NetError('bad_request', `${key} is not valid.`)
  if (!row.absolutePath)
    for (const key of ['path', 'oldPath'])
      if (
        value[key] !== undefined &&
        (typeof value[key] !== 'string' ||
          (value[key] as string).includes('\0') ||
          looksAbsolute(value[key] as string))
      )
        throw new NetError('bad_request', `${key} must be a path inside the thread's folder.`)
  if (row.sequenced) {
    if (!Number.isSafeInteger(value.seq) || (value.seq as number) < 1)
      throw new NetError('bad_request', `${method} needs a number (seq) of 1 or more.`)
    if (
      value.data !== undefined &&
      (typeof value.data !== 'string' || value.data.length > ROUTED_PTY_INPUT_MAX_CHARS)
    )
      throw new NetError('bad_request', `data is a text of at most ${ROUTED_PTY_INPUT_MAX_CHARS} characters.`)
    for (const [key, max] of [
      ['cols', ROUTED_PTY_MAX_COLS],
      ['rows', ROUTED_PTY_MAX_ROWS]
    ] as const)
      if (
        value[key] !== undefined &&
        (!Number.isSafeInteger(value[key]) || (value[key] as number) < 1 || (value[key] as number) > max)
      )
        throw new NetError('bad_request', `${key} is a whole number from 1 to ${max}.`)
    if (method === 'pty.resize' && (value.cols === undefined || value.rows === undefined))
      throw new NetError('bad_request', 'pty.resize needs cols and rows.')
  }
  // A terminal opened from another computer is a project shell, like the ones its own panel opens.
  if ((method === 'pty.create' || method === 'pty.bot.create') && !isProjectShellAgentId(String(value.agentId)))
    throw new NetError('bad_request', 'A terminal from another computer is a project shell.')
  return value
}

/** `params` without `keys`, for what a retry is matched on; anything but a plain object is kept as it is. */
function withoutKeys(params: unknown, keys: readonly string[]): unknown {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return params
  return Object.fromEntries(Object.entries(params).filter(([key]) => !keys.includes(key)))
}

/**
 * The owner side of the routed API: every row of `ROUTED_METHODS` is a Net method `routed.<method>`
 * that runs the same protocol handler a Mousse window on this computer would, as a person on another
 * of the user's computers (`clientType: 'bridge'`).
 *
 * Who may call is decided before a handler runs, by the `routed` family checks in `NetService` (the
 * "Works on threads" grant, not blocked here, the owner's switch, the terminal switch). This class
 * decides what a call may touch: the row's exact keys, a thread or project that is in this profile,
 * and secondary ids that belong to the thread.
 */
export class OwnerRoutes {
  private readonly backend: MmsRemoteBackend
  readonly pages: ReplyPages
  /** The terminals other computers opened here, who opened them, and when each has to end. */
  readonly terminals: RoutedTerminals
  private readonly clock: Pick<Clock, 'now'>
  constructor(private readonly options: OwnerRoutesOptions) {
    this.backend = new MmsRemoteBackend(
      options.services,
      () => options.services.protocolSequence(),
      undefined,
      (node) => options.policy.get(node).maxPermissionMode,
      (node) => accessPresetOf(options.policy.get(node)) === 'full'
    )
    this.clock = options.clock ?? systemClock
    this.pages = options.pages ?? new ReplyPages(this.clock)
    this.terminals = new RoutedTerminals({
      services: options.services,
      audit: options.audit,
      clock: this.clock,
      connected: options.connected,
      name: options.deviceName,
      awayMs: options.terminalAwayMs,
      sweepMs: options.terminalSweepMs
    })
    options.services.routedTerminals = this.terminals
    // A held message from an agent of a device runs at Continue in what the device may do then (issue #2045).
    options.services.orchestrator.remoteSenderPolicy = (node) => options.policy.get(node as NodeId)
    this.remoteAgent = new RemoteAgentCalls({
      services: options.services,
      policy: options.policy,
      deviceName: (node) => options.deviceName?.(node) ?? 'another computer'
    })
    this.devices = options.devices ?? new DevicesHost(devicesHostPorts(options.services, options.policy))
  }
  /** Calls marked as an agent's (`remoteAgent.ts`). */
  private readonly remoteAgent: RemoteAgentCalls
  /** Settings → Devices of this computer, read and changed from another one (`devices.*`). */
  readonly devices: DevicesHost

  register(): void {
    for (const [method, row] of Object.entries(ROUTED_METHODS))
      this.options.rpc.register(this.methodFor(method, row))
    this.registerTransport()
    const stops = [
      this.options.policy.onChange((event) => {
        // The device's terminals end the moment its terminal switch goes off, or it is blocked: a shell
        // that was already open must not outlive the permission that opened it.
        if (event.before.terminal && !event.after.terminal)
          this.terminals.end('terminal_off', event.node)
        if (!event.after.blocked || event.before.blocked) return
        this.terminals.end('blocked', event.node)
        // A device that is blocked has nothing held for it: the results waiting to be fetched and the
        // values it staged go with it.
        this.pages.dropCaller(event.node)
        this.options.staging?.dropCaller(event.node)
        // What the device queued, made a rule of and started is taken away too.
        this.cleanUp(event.node)
      })
    ]
    // Values staged before a restart that nobody came back for are looked for now, and then every minute.
    if (this.options.staging) stops.push(this.options.staging.start())
    this.stops = stops
  }

  /**
   * Stops serving. A device's terminal still open ends first and is written to the audit, so turning Net or
   * Bridge off (or closing the profile) leaves no shell running for a device that can no longer be answered for.
   */
  async close(): Promise<void> {
    for (const stop of this.stops.splice(0)) stop()
    if (this.options.services.routedTerminals === this.terminals)
      this.options.services.routedTerminals = undefined
    await this.terminals.close()
  }
  private stops: Array<() => void> = []

  /**
   * The methods that carry the API itself. They hold to the same checks as a row (the grant, the
   * block, the owner's switch), and each reply is a `RoutedReply`, so a caller handles refusals once.
   */
  private registerTransport(): void {
    const { rpc, track } = this.options
    const common = { family: 'routed' as const, requires: ['settings'] as NodeCapability[] }
    rpc.register({
      ...common,
      method: routedNetMethod('page'),
      capability: ROUTED_TRANSPORT_METHODS.page.capability,
      mutating: false,
      ephemeral: true,
      validate: (params) => {
        const value = exactKeys('page', ROUTED_TRANSPORT_METHODS.page.keys, params)
        if (
          typeof value.id !== 'string' ||
          value.id.length > 64 ||
          !Number.isSafeInteger(value.index) ||
          (value.index as number) < 0
        )
          throw new NetError('bad_request')
        return { id: value.id, index: value.index }
      },
      handle: (params, context) => {
        const { id, index } = params as { id: string; index: number }
        const page: RoutedPage | undefined = this.pages.page(context.caller.node, id, index)
        return Promise.resolve(
          page
            ? ({ ok: true, result: page } satisfies RoutedReply)
            : ({
                ok: false,
                error: {
                  code: 'page_expired',
                  message: 'That result is no longer held. Ask for it again.'
                }
              } satisfies RoutedReply)
        )
      }
    })
    if (this.options.streams) {
      const validateStream = (name: 'stream.open' | 'stream.close') => (params: unknown) => {
        const value = exactKeys(name, ROUTED_TRANSPORT_METHODS[name].keys, params)
        if (!(ROUTED_STREAM_KINDS as readonly unknown[]).includes(value.kind))
          throw new NetError('bad_request', 'That is not a kind of stream.')
        for (const key of ['threadId', 'ptyId'])
          if (value[key] !== undefined && !text(value[key]))
            throw new NetError('bad_request', `${key} is not valid.`)
        if (value.botId !== undefined && !isBotId(value.botId)) throw new NetError('bad_request', 'botId is not valid.')
        return value
      }
      rpc.register({
        ...common,
        method: routedNetMethod('stream.open'),
        capability: ROUTED_TRANSPORT_METHODS['stream.open'].capability,
        mutating: false,
        ephemeral: true,
        validate: validateStream('stream.open'),
        handle: (params, context) => track(this.openStream(params as never, context))
      })
      rpc.register({
        ...common,
        method: routedNetMethod('stream.close'),
        capability: ROUTED_TRANSPORT_METHODS['stream.close'].capability,
        mutating: false,
        ephemeral: true,
        validate: validateStream('stream.close'),
        handle: (params, context) =>
          track(
            Promise.resolve().then(() => {
              this.options.streams!.close(context.caller.node, params as never)
              return { ok: true, result: { closed: true } } satisfies RoutedReply
            })
          )
      })
    }
    if (this.options.staging)
      rpc.register({
        ...common,
        method: routedNetMethod('stage'),
        capability: ROUTED_TRANSPORT_METHODS.stage.capability,
        mutating: true,
        uploadEnabled: true,
        validate: (params) => {
          const value = exactKeys('stage', ROUTED_TRANSPORT_METHODS.stage.keys, params)
          const input = value.input as Partial<RpcArtifactRef> | undefined
          if (
            !isPlainObject(input) ||
            Object.keys(input).sort().join() !== 'blob,event,stream' ||
            !isId('stream', input.stream) ||
            !isId('event', input.event) ||
            !isBlobId(input.blob)
          )
            throw new NetError('bad_request')
          return { input: { stream: input.stream, event: input.event, blob: input.blob } }
        },
        handle: (params, context) =>
          track(
            Promise.resolve(
              this.options.staging!.stage(
                (params as { input: RpcArtifactRef }).input,
                context.caller.node,
                context
              )
            )
          )
      })
    if (this.options.staging)
      rpc.register({
        ...common,
        method: routedNetMethod('stage.open'),
        capability: ROUTED_TRANSPORT_METHODS['stage.open'].capability,
        mutating: true,
        // Its answer is what the owner holds of the value, true whenever it was taken; the caller leaving changes none of it.
        finishesOnCancel: true,
        validate: validateStageOpen,
        handle: (params, context) =>
          track(
            Promise.resolve().then(() =>
              this.options.staging!.openParts(params as ReturnType<typeof validateStageOpen>, context.caller.node)
            )
          )
      })
    if (this.options.staging)
      rpc.register({
        ...common,
        method: routedNetMethod('send.open'),
        capability: ROUTED_TRANSPORT_METHODS['send.open'].capability,
        mutating: true,
        // Its answer is what the owner holds of the value, true whenever it was taken; the caller leaving changes none of it.
        finishesOnCancel: true,
        validate: validateSendOpen,
        handle: (params, context) =>
          track(
            Promise.resolve().then(() => {
              const opening = params as ReturnType<typeof validateSendOpen>
              // A message's file sent raw with it may be a long video; its other values are read whole, and are held to
              // `ROUTED_STAGE_ITEM_BYTES` when the call reads them (`RoutedStaging.resolve`).
              return this.options.staging!.openSend(
                SENT_FILES_METHODS.has(opening.method) ? { ...opening, item: THREAD_SENT_FILE_BYTES } : opening,
                context.caller.node
              )
            })
          )
      })
    if (this.options.staging)
      rpc.register({
        ...common,
        method: routedNetMethod('stage.part'),
        capability: ROUTED_TRANSPORT_METHODS['stage.part'].capability,
        mutating: true,
        // Its answer is what the owner holds of the value, true whenever it was taken; the caller leaving changes none of it.
        finishesOnCancel: true,
        validate: validateStagePart,
        handle: (params, context) => {
          const part = params as ReturnType<typeof validateStagePart>
          return track(
            Promise.resolve().then(() =>
              this.options.staging!.stagePart({ ...part, data: Buffer.from(part.dataB64, 'base64') }, context.caller.node)
            )
          )
        }
      })
  }

  private async openStream(
    request: RoutedStreamRequest,
    context: RpcContext
  ): Promise<RoutedReply> {
    const { services, audit, policy, streams } = this.options
    const node = context.caller.node
    try {
      const need = (key: 'threadId' | 'botId' | 'ptyId', wanted: boolean): void => {
        if ((request[key] !== undefined) !== wanted)
          throw new NetError(
            'bad_request',
            `A ${request.kind} stream ${wanted ? 'needs' : 'takes no'} ${key}.`
          )
      }
      // A terminal is a thread's or a bot's, never both.
      const bot = request.kind === 'terminal' && request.botId !== undefined
      need('threadId', request.kind === 'thread' || (request.kind === 'terminal' && !bot))
      need('botId', bot)
      need('ptyId', request.kind === 'terminal')
      const shared = (): void => {
        if (request.threadId && !this.sharedThread(request.threadId))
          throw new DomainRpcError('thread_not_found', 'Thread not found', {
            threadId: request.threadId
          })
      }
      shared()
      // Checked again once a thread's transcript has been read, before the stream opens: the call was not given up
      // (its session closed), the caller may still make it (its delegation may have expired meanwhile, or the
      // device was blocked), and the thread is still one this computer shares.
      const stillAllowed = (): void => {
        if (context.signal.aborted) throw new NetError('cancelled')
        this.options.rpc.authorizedMethod(routedNetMethod('stream.open'), context.caller)
        shared()
      }
      if (request.kind === 'terminal') {
        // The device's terminal switch decides whether it may see terminal output, here and on every record.
        if (!policy.get(node).terminal)
          throw new NetError('forbidden', undefined, { details: { reason: 'terminal_off' } })
        // A bot's terminal is read by its bot (`botTerminalOwner`), as a thread's is by its thread.
        const owner = bot ? botTerminalOwner(request.botId!) : request.threadId!
        if (!(await this.belongs('pty', request.ptyId!, owner)) || (bot && !this.openedBy(node, request.ptyId!)))
          throw notFoundFor('pty', request.ptyId!, owner)
      }
      const opened = await streams!.open(node, request, stillAllowed)
      audit.countRead(node, 0)
      return { ok: true, result: opened }
    } catch (error) {
      const refusal = refusalOf(error)
      if (!refusal) throw error
      audit.countRead(node, 0)
      return { ok: false, error: refusal }
    }
  }

  methodFor(method: string, row: RoutedRow): RpcMethod {
    return {
      method: routedNetMethod(method),
      family: 'routed',
      capability: row.capability as NodeCapability,
      requires: ['settings'],
      ...(row.terminal ? { needsTerminal: true } : {}),
      // A numbered change changes something but keeps nothing in the ledger; a read keeps nothing either.
      mutating: row.durable || row.sequenced === true,
      ...(row.sequenced
        ? { sequenced: true }
        : row.durable
          ? { ledgerResultMaxBytes: ROUTED_LEDGER_RESULT_MAX_BYTES }
          : { ephemeral: true }),
      validate: (params) => validateRoutedParams(method, row, params),
      // Settings → Devices of this computer: only one of its paired computers, never a phone, may call it or look up
      // what it answered. A confirmed change that ended the caller's own Full control answers the call that made it,
      // even when that call was stopped while the change ran (`DevicesHost.write` never stops half way).
      ...(method.startsWith('devices.')
        ? {
            authorize: (_params: unknown, context: RpcContext) => this.devices.admit(context.caller.node),
            authorizeResult: (_execution: unknown, caller: RpcContext['caller']) => this.devices.admit(caller.node),
            ...(row.durable
              ? {
                  finishesOnCancel: true,
                  answersOwnCut: (result: unknown) =>
                    (result as { ok?: unknown; result?: { cut?: unknown } } | null)?.ok === true &&
                    (result as { result: { cut?: unknown } }).result?.cut === true
                }
              : {})
          }
        : {}),
      // A display-only key (a bot's name and face) is no part of what a retry is matched on (#2010).
      // Nor is a secret value (`/secform`): the ledger keeps no hash of one.
      ...(ROUTED_DISPLAY_ONLY_KEYS[method] || ROUTED_SECRET_KEYS[method]
        ? { ledgerMatch: (params: unknown) => withoutKeys(params, [...(ROUTED_DISPLAY_ONLY_KEYS[method] ?? []), ...(ROUTED_SECRET_KEYS[method] ?? [])]) }
        : {}),
      handle: (params, context) =>
        this.options.track(this.run(method, row, params as Record<string, unknown>, context))
    }
  }

  private async run(
    method: string,
    row: RoutedRow,
    sent: Record<string, unknown>,
    context: RpcContext
  ): Promise<RoutedReply | RoutedPagedReply> {
    const { audit, staging } = this.options
    const node = context.caller.node
    let params = sent
    // The staged values this call uses; they are used up once the call has gone through.
    let stagedIds: string[] = []
    let consumed = false
    let entered = false
    let savingLarge = false
    let marked: RemoteAgentCall | undefined
    // The files a message brought (`files`), kept until the message is refused.
    let keptFiles: KeptThreadFiles | undefined
    // The files it brought raw (`sentFiles`): values of its send, claimed by their paths, used up with its staged values.
    let sentFiles: SentThreadFile[] | undefined
    let sentPaths: Map<string, string> | undefined
    let sentIds: string[] = []
    // Where the stream of this computer is before the snapshot is read, so no record is marked as already
    // applied that the snapshot does not hold.
    const head =
      method === 'thread.snapshot' && typeof params.threadId === 'string'
        ? this.options.streams?.head(node, params.threadId)
        : undefined
    const named = params[row.threadIds?.[0] ?? 'threadId']
    const thread = typeof named === 'string' ? named : undefined
    let project = typeof params.projectId === 'string' ? params.projectId : undefined
    // `projects.open` names a path of the owner's disk: the audit keeps the project it opened, or a short
    // hash of the path it was refused, never the path itself.
    if (method === 'projects.open' && typeof params.path === 'string')
      project = `path:${createHash('sha256').update(params.path).digest('hex').slice(0, 12)}`
    // The first terminal a device opens here is worth telling the owner (below). Read before this call's own row is written.
    // A thread's terminal or a bot's: both are a shell here, opened, counted and ended alike.
    const opensTerminal = method === 'pty.create' || method === 'pty.bot.create'
    const firstTerminal = opensTerminal && !audit.has(node, 'pty.create') && !audit.has(node, 'pty.bot.create')
    // The first folder it registers as a project here, in the same way.
    const firstFolder = method === 'projects.open' && !audit.has(node, 'project.first_open')
    // The first change a device makes on a thread here, in any form (a send, a rename, a save, a Git action).
    // A change of this computer's devices is not work on its threads.
    const firstUse =
      row.durable && !row.sequenced && !row.terminal && !method.startsWith('devices.') && !this.toldFirstUse.has(node) && !audit.has(node, 'thread.first_use')
    let slot: TerminalClaim | undefined
    try {
      // Nothing has run yet: a call that was cancelled before it started is a refusal, not an unknown outcome.
      if (context.signal.aborted)
        throw new DomainRpcError('cancelled', 'The request was cancelled before it started.')
      // Reads whose result can be megabytes build several copies of it; a computer may have two under way.
      if (ROUTED_LARGE_READS.includes(method)) {
        this.enterLargeRead(node)
        entered = true
      }
      // A save sent staged is a large one (up to 25 MiB): its text, its bytes and the file it replaces are all in memory
      // together, so a computer saves one at a time. A refusal, not a wait: the caller tries again when the first is done.
      if (
        (method === 'files.write' || method === 'files.save') &&
        isPlainObject(params[ROUTED_STAGED_KEY]) &&
        Object.hasOwn(params[ROUTED_STAGED_KEY] as object, 'content')
      ) {
        if (this.largeSaves.has(node))
          throw new DomainRpcError(
            'rate_limited',
            'Another large save from this computer is still being written. Try again when it is done.'
          )
        this.largeSaves.add(node)
        savingLarge = true
      }
      if (SENT_FILES_METHODS.has(method) && params[ROUTED_SENT_FILES_KEY] !== undefined) {
        // Inline or staged (`stagedValues.files`, restored by `unstage` below): either way never beside `sentFiles`.
        const staged = params[ROUTED_STAGED_KEY]
        if (params[ROUTED_FILES_KEY] !== undefined || (isPlainObject(staged) && Object.hasOwn(staged, ROUTED_FILES_KEY)))
          throw new DomainRpcError('invalid_params', 'A message carries its files as files or as sentFiles, never both.')
        sentFiles = checkSentThreadFiles(params[ROUTED_SENT_FILES_KEY])
      }
      const sentNamed = sentFiles?.map((file) => file.stage) ?? []
      if (params[ROUTED_STAGED_KEY] !== undefined) {
        const unstaged = await this.unstage(params, node, method, sentNamed)
        params = unstaged.params
        stagedIds = unstaged.ids
      }
      if (sentFiles) {
        if (!staging) throw new DomainRpcError('stage_unavailable', 'This computer does not take staged values.')
        // Claimed where they are, never read here: each byte was checked against its digest as it arrived.
        sentPaths = await staging.claimFiles(node, sentNamed, method, stagedIds)
        sentIds = sentNamed
      }
      // A call marked as an agent's (another computer's daemon sets it, never a window or a phone): the owner handles it as
      // an agent's, never as a person's (`remoteAgent.ts`). The mark is taken off before anything else reads the call.
      if (params[ROUTED_AGENT_KEY] !== undefined) {
        const { [ROUTED_AGENT_KEY]: raw, ...rest } = params
        marked = {
          node,
          mark: parseRoutedAgentMark(raw),
          asPerson: async (asMethod, asParams) => mmsJson(await dispatchMethod({ ...this.handlerContext(context), routedAgent: true }, asMethod, asParams)),
          createThread: (createParams, started) =>
            this.options.services.runOwnedRequest(routedNetMethod('threads.create'), () => this.backend.createThreadForAgent(createParams, { node }, started))
        }
        params = rest
      }
      await this.assertOwned(node, method, row, params)
      if (method.startsWith('providers.')) {
        this.options.providerEvents?.admit(node, method, params)
        // Which program an agent is, and what it runs with, decide what runs here: as much as a terminal, so the same switch.
        const entry = (instanceId: string) => this.options.services.providerInstances?.get(instanceId)?.config
        if (choosesProgram(method, params, entry) && !this.options.policy.get(node).terminal)
          throw new DomainRpcError(
            'forbidden',
            "Choosing, installing or removing the program an agent runs there needs terminal access to that computer."
          )
      }
      // Connecting GitHub here installs GitHub CLI and signs it in to an account every agent here then uses: as much as a
      // terminal, so the same switch.
      if (method === 'sourceControl.connect' && !this.options.policy.get(node).terminal)
        throw new DomainRpcError('forbidden', 'Connecting GitHub on that computer needs terminal access to it.')
      // Trusting a repository's Git settings lets Mousse run the programs its filters name (git-crypt, a local Git LFS)
      // whenever it uses Git there: as much as a terminal, so the same switch.
      if (method === 'projects.trustGitSettings' && !this.options.policy.get(node).terminal)
        throw new DomainRpcError('forbidden', "Trusting a repository's Git settings on that computer needs terminal access to it.")
      // Trusting a folder Git refuses changes the person's global Git config there: the same switch.
      if (method === 'orchestrator.trustSetupFolder' && !this.options.policy.get(node).terminal)
        throw new DomainRpcError('forbidden', "Trusting a project's folder for Git on that computer needs terminal access to it.")
      // Terminals: a device whose terminal switch is on (the row's own check) works in every terminal of the thread, as
      // a window here does (the `owned` check above holds it to the thread's); it takes a slot before it starts one,
      // and each numbered input is applied once.
      if (method === 'pty.create') slot = this.terminals.claim(node, thread!, String(params.agentId))
      if (method === 'pty.bot.create') slot = this.terminals.claim(node, botTerminalOwner(String(params.botId)), String(params.agentId))
      if ((method === 'pty.kill' || method === 'pty.bot.kill') && typeof params.ptyId === 'string') this.terminals.markKilled(node, params.ptyId)
      // Files sent with a message (`files`, staged or inline): checked, written to the thread's attachment folder, and
      // named in the message's text by their paths, as the composer here names an attached file. The thread's agent
      // reads them as files; nothing opens or runs them. A refused message takes its files back off the disk.
      if ((method === 'orchestrator.send' || method === 'queue.enqueue') && params[ROUTED_FILES_KEY] !== undefined) {
        const { [ROUTED_FILES_KEY]: sentFiles, ...rest } = params
        if (typeof rest.content !== 'string') throw new DomainRpcError('invalid_params', 'content must be a string.')
        keptFiles = await keepThreadFiles(thread!, checkThreadFiles(sentFiles))
        params = { ...rest, content: withAttachedFiles(rest.content, keptFiles.entries) }
      }
      // Files sent raw with it (`sentFiles`): checked by their names and first bytes, kept in the thread's own folder
      // (linked to the files that arrived, never read whole), and named in its text as `files` are.
      if (sentFiles) {
        const { [ROUTED_SENT_FILES_KEY]: _sent, ...rest } = params
        if (typeof rest.content !== 'string') throw new DomainRpcError('invalid_params', 'content must be a string.')
        keptFiles = await keepSentThreadFiles(
          thread!,
          this.options.services.threads.getThreadDir(thread!),
          sentFiles.map((file) => ({ name: file.name, path: sentPaths!.get(file.stage)! }))
        )
        params = { ...rest, content: withAttachedFiles(rest.content, keptFiles.entries) }
      }
      let result: unknown
      if (row.sequenced) {
        const verdict = await this.terminals.admitInput(node, params.ptyId as string, params.seq as number)
        // A resend of a number that was applied: answered with where this computer is, and not typed again.
        if (verdict.duplicate)
          return {
            ok: true,
            result: { ok: true, duplicate: true, lastSeq: verdict.lastSeq }
          } satisfies RoutedReply
        const sent = typeof params.data === 'string' ? Buffer.byteLength(params.data) : 0
        result = await verdict.apply(sent, () => this.dispatch(method, row, params, context, head))
      } else if (method === 'devices.read') result = await this.devices.read(node)
      // Settings → Devices of this computer: the host decides, from this computer's own row for the caller.
      else if (method.startsWith('devices.')) result = await this.devices.write(node, method, params)
      else if (method === 'providers.events')
        // What happened to the provider operations this computer started here, from memory (never the ledger or disk).
        result = this.options.providerEvents?.read(node, params.after, params.ack) ?? { cursor: 0, events: [] }
      // A thread agent's browser: its hold and input are the device's, bound to it, never to a window here.
      else if (method.startsWith('browser.view.')) result = await this.threadBrowser(method, params, context.caller)
      else result = marked ? await this.remoteAgent.run(method, params, marked) : await this.dispatch(method, row, params, context, head, slot)
      if (method.startsWith('providers.')) {
        this.options.providerEvents?.called(node, method, result)
        // Launch arguments and variable values often hold keys: a computer that may not use a terminal here reads only
        // the variables' names. A change's reply is kept in the request ledger and answered again to a retry, maybe
        // after that access is gone, so it never carries them: the page reads them with the list, checked each time.
        if (row.durable || !this.options.policy.get(node).terminal) result = withHiddenLaunchSettings(result)
      }
      // A thread a bot started names that bot only to a computer that reaches it ("Started by a bot" otherwise).
      // A durable reply can be replayed from the ledger after a bot's Reach changes.
      const reach = this.options.services.botReach
      if (!row.sequenced) result = withHiddenBots(result, reach?.hiddenFor(node), !reach || row.durable)
      // A caller that runs an older Mousse reads a thread's archive time only as `settledAt`.
      if (!row.sequenced) result = withLegacySettledAtIn(result)
      if (method === 'projects.open')
        project = (result as { project?: { id?: string } }).project?.id ?? project
      if (opensTerminal) {
        const cancelled = slot!.cancelled
        slot!.finish()
        // The device lost its right while the shell was starting: the shell was stopped as it appeared.
        if (cancelled)
          throw new DomainRpcError(
            'terminal_ended',
            'This device may no longer have a terminal here, so the one that was starting was stopped.'
          )
      }
      const reply: RoutedReply = {
        ok: true,
        result: row.durable
          ? withoutLocalLists(method, result)
          : this.withTerminalState(node, method, result)
      }
      const bytes = byteLength(reply)
      if (stagedIds.length || sentIds.length) {
        staging?.consume([...stagedIds, ...sentIds])
        consumed = true
      }
      // A numbered change is not audited call by call (that would be a row per key press): the terminal's
      // opening, its end and the bytes it carried are.
      if (row.sequenced) return reply
      if (row.durable)
        audit.record({ node, method, thread, project, outcome: 'ok', kind: 'change', ...(marked ? { actor: 'agent' as const } : {}) })
      else audit.countRead(node, bytes)
      if (firstUse) {
        this.toldFirstUse.add(node)
        audit.record({ node, method: 'thread.first_use', thread, project, outcome: 'first_use', kind: 'change' })
        // Registering a folder says more than "is working on threads", so its notice is the one shown.
        if (!firstFolder)
          try {
            this.options.onFirstUse?.({
              node,
              name: this.options.deviceName?.(node) ?? 'Another computer',
              ...(thread ? { threadId: thread } : {})
            })
          } catch {
            // A notice that cannot be shown does not undo the change.
          }
      }
      if (firstFolder) {
        audit.record({ node, method: 'project.first_open', project, outcome: 'first_folder', kind: 'change' })
        try {
          const projectName = project ? this.options.services.projects.getProject(project)?.name : undefined
          this.options.onFirstProject?.({
            node,
            name: this.options.deviceName?.(node) ?? 'Another computer',
            ...(projectName ? { projectName } : {})
          })
        } catch {
          // A notice that cannot be shown does not undo the open.
        }
      }
      // The first terminal a device opens is a row of its own, and a desktop notification where a window can show one.
      if (firstTerminal) {
        audit.record({ node, method: 'pty.first_open', thread, outcome: 'first_terminal', kind: 'change' })
        try {
          this.options.onFirstTerminal?.({
            node,
            name: this.options.deviceName?.(node) ?? 'Another computer',
            // A bot's terminal is no thread's.
            ...(thread ? { threadId: thread } : {})
          })
        } catch {
          // A notice that cannot be shown does not undo the terminal.
        }
      }
      // A read has no ledger and no artifact to carry a reply that does not fit one RPC reply: the
      // owner keeps it for a minute and the caller fetches it in pages. A durable result goes through
      // the artifact publisher.
      if (!row.durable && bytes > ROUTED_REPLY_MAX_BYTES)
        return { ok: true, paged: this.pages.hold(node, reply) }
      return reply
    } catch (error) {
      const refusal = refusalOf(error)
      // A numbered call has no ledger to leave "uncertain": a shell that cannot take the input says so.
      if (!refusal && row.sequenced && !(error instanceof NetError)) {
        // Fixed words: what the shell said can name folders and internals of this computer, and stays in its log.
        console.error(
          'Routed terminal input failed',
          errorDiagnostic(normalizeAppError(error, 'handler_error'), method)
        )
        return {
          ok: false,
          error: { code: 'pty_unavailable', message: 'The terminal cannot take that input.' }
        } satisfies RoutedReply
      }
      if (!refusal) {
        // Not something the handler refused on purpose: it may have made part of its change. The ledger
        // records `outcome_uncertain` for a durable call, the audit says so, and the owner keeps the diagnostic.
        if (!(error instanceof NetError))
          console.error(
            'Routed request failed',
            errorDiagnostic(normalizeAppError(error, 'handler_error'), method)
          )
        if (row.durable)
          audit.record({ node, method, thread, project, outcome: 'uncertain', kind: 'change', ...(marked ? { actor: 'agent' as const } : {}) })
        throw error
      }
      // A message refused for certain never shows its files: they go. One whose outcome is unknown keeps them.
      void keptFiles?.discard()
      // A refused read is only counted: a device cannot fill the audit with reads it knows will fail.
      if (row.durable)
        audit.record({ node, method, thread, project, outcome: refusal.code, kind: 'refused', ...(marked ? { actor: 'agent' as const } : {}) })
      else if (!row.sequenced) audit.countRead(node, 0)
      return { ok: false, error: refusal }
    } finally {
      // A terminal that did not start gives its slot back.
      slot?.abandon()
      // A call that did not use its staged values up gives them back, so they can be sent in a call that does.
      if (stagedIds.length && !consumed) staging?.release(stagedIds)
      if (sentIds.length && !consumed) staging?.release(sentIds)
      if (entered) this.leaveLargeRead(node)
      if (savingLarge) this.largeSaves.delete(node)
    }
  }

  /** What a device needs to know about a terminal it reads: where this computer is in its input numbers (`lastSeq`). */
  private withTerminalState(node: NodeId, method: string, result: unknown): unknown {
    if (!isPlainObject(result)) return result
    if ((method === 'pty.isAlive' || method === 'pty.bot.isAlive' || method === 'pty.lookup') && result.alive === true)
      return { ...result, lastSeq: this.terminals.lastSeq(node, String(result.ptyId)) }
    if (method === 'pty.list' && Array.isArray(result.ptys))
      return {
        ...result,
        ptys: result.ptys.map((entry) =>
          isPlainObject(entry) ? { ...entry, lastSeq: this.terminals.lastSeq(node, String(entry.ptyId)) } : entry
        )
      }
    return result
  }

  private readonly largeSaves = new Set<NodeId>()
  /** The clean-ups of blocked devices under way. */
  private readonly cleanups = new Set<Promise<void>>()
  private cleanUp(node: NodeId): void {
    const cleanup: Promise<void> = this.options
      .track(cleanUpBlockedDevice(this.options.services, node))
      .then(
        () => undefined,
        () => undefined
      )
      .finally(() => this.cleanups.delete(cleanup))
    this.cleanups.add(cleanup)
  }

  /**
   * Cleans up after every device that is blocked now. A block made while Bridge was off, or one whose
   * clean-up a restart cut short, is finished here when Bridge starts. Running it twice does no harm:
   * what it removes is gone the second time.
   */
  cleanUpBlockedDevices(): void {
    for (const row of this.options.policy.list()) if (row.blocked) this.cleanUp(row.node)
  }

  /** Resolves when the clean-up of every device blocked so far is done. */
  async cleanedUp(): Promise<void> {
    while (this.cleanups.size) await Promise.all([...this.cleanups])
  }

  private readonly largeReads = new Map<NodeId, number>()
  private enterLargeRead(node: NodeId): void {
    const running = this.largeReads.get(node) ?? 0
    if (running >= ROUTED_LARGE_READS_PER_CALLER) {
      logBusy(`largeReads:${node}`, `refused a large read from ${node}: ${running} already running (routedLargeReadsPerCaller ${ROUTED_LARGE_READS_PER_CALLER})`)
      throw busyError({ limit: 'routedLargeReadsPerCaller', value: ROUTED_LARGE_READS_PER_CALLER, side: 'this_computer' })
    }
    this.largeReads.set(node, running + 1)
  }
  private leaveLargeRead(node: NodeId): void {
    const running = (this.largeReads.get(node) ?? 1) - 1
    if (running > 0) this.largeReads.set(node, running)
    else this.largeReads.delete(node)
  }

  /**
   * Puts the staged values back into the call, after the row's own checks have passed the call as it was
   * sent. A staged value is the JSON text of the value it stands for, so what the handler gets is what an
   * inline call would have carried, and the handler checks it the same way. The row's checks do not look
   * at a value's content, so a check of that kind added to a row later has to look at staged values too.
   */
  private async unstage(
    params: Record<string, unknown>,
    node: NodeId,
    method: string,
    sentFiles: readonly string[] = []
  ): Promise<{ params: Record<string, unknown>; ids: string[] }> {
    const { staging } = this.options
    if (!staging)
      throw new DomainRpcError('stage_unavailable', 'This computer does not take staged values.')
    const named = params[ROUTED_STAGED_KEY] as Record<string, string>
    const ids = Object.values(named)
    // The files the call names as sent raw (`sentFiles`) are the rest of the same send.
    const bytes = await staging.resolve(node, ids, method, sentFiles)
    const { [ROUTED_STAGED_KEY]: _staged, ...rest } = params
    const filled: Record<string, unknown> = { ...rest }
    for (const [key, id] of Object.entries(named)) {
      try {
        filled[key] = JSON.parse(bytes.get(id)!.toString('utf8'))
      } catch {
        staging.release(ids)
        throw new DomainRpcError('stage_invalid', 'A staged value is not what it was said to be.', {
          stage: id
        })
      }
    }
    return { params: filled, ids }
  }

  /**
   * What a routed caller gets of a result that a window would get whole, where whole is too much: a
   * snapshot of a long thread carries the newest messages that fit 16 MiB (and says where the older
   * ones begin), images keep their data only for the newest, and queued images are fetched one at a
   * time (`thread.messageImage`). A caller that holds a private stream for the thread is told where
   * the stream is, so it applies nothing older than that.
   */
  private shape(
    method: string,
    result: unknown,
    head: { stream: string; epoch: number; seq: number } | undefined
  ): unknown {
    if (method !== 'thread.snapshot' || !isPlainObject(result)) return result
    type WithImages = { images?: unknown }
    const snapshot = result as {
      messages?: unknown[]
      queue?: WithImages[]
      claimed?: WithImages[]
      earlier?: { before: string; count: number }
    }
    const kept = newestMessages(
      withImageBudget((snapshot.messages ?? []) as Array<{ id: string; images?: unknown }>),
      ROUTED_SNAPSHOT_MESSAGE_BYTES
    )
    return {
      ...snapshot,
      messages: kept.messages,
      ...(Array.isArray(snapshot.queue) ? { queue: snapshot.queue.map(withoutImageData) } : {}),
      ...(Array.isArray(snapshot.claimed)
        ? { claimed: snapshot.claimed.map(withoutImageData) }
        : {}),
      // A snapshot that was already a page (a long thread kept in thread.db) adds what it left out.
      ...(kept.earlier
        ? { earlier: { before: kept.earlier.before, count: kept.earlier.count + (snapshot.earlier?.count ?? 0) } }
        : {}),
      ...(head ? { streamHead: head } : {})
    }
  }

  /**
   * A listed thread another of the user's computers may reach: never a private one (`Thread.localOnly`), one below a
   * private one through its lineage, or a personal bot's (`Thread.botOwned`), which answer as if they did not exist.
   */
  private sharedThread(threadId: string): boolean {
    const { threads } = this.options.services
    const thread = threads.getThread(threadId)
    return Boolean(thread) && !thread!.botOwned && !isLocalOnlyThread(thread!, threads.listAllThreads()) && otherComputersSee(threads)(threadId, thread)
  }

  /**
   * Throws unless `caller` may watch the browser of `threadId` here now, as its `browser.view.get` call would be checked:
   * the pairing and the routed family's policy (Works on threads, not blocked, the owner's switch), and a thread of this
   * profile this computer shares. A thread that is not (any more) is refused as gone (`stream_unknown`). Read on every
   * watch of a view's stream (`RemoteThreadBrowsers`), which carries no call of its own.
   */
  admitThreadView(caller: RpcContext['caller'], threadId: string): void {
    this.options.rpc.authorizedMethod(routedNetMethod('browser.view.get'), caller)
    if (!text(threadId) || !this.sharedThread(threadId)) throw new NetError('stream_unknown', 'This thread is gone.')
  }

  /** Throws unless `caller` may still take and use a thread's browser here, as its `browser.view.hold` would be checked. */
  mayUseThreadBrowser(caller: RpcContext['caller']): void {
    this.options.rpc.authorizedMethod(routedNetMethod('browser.view.hold'), caller)
  }

  /** `browser.view.get`, `hold`, `tab`, `send` and `files`, after the row's checks: the params' shapes, then the thread's browser. */
  private async threadBrowser(method: string, params: Record<string, unknown>, caller: RpcContext['caller']): Promise<unknown> {
    const browsers = this.options.threadBrowsers
    if (!browsers) throw new DomainRpcError('not_supported', "This computer can't show its threads' browsers.")
    const threadId = params.threadId as string
    if (params.viewId !== undefined && !isWatchId(params.viewId)) throw new DomainRpcError('invalid_params', 'viewId must be an id')
    try {
      switch (method) {
        case 'browser.view.get':
          return await browsers.view(caller, threadId, params.viewId as string | undefined)
        case 'browser.view.hold':
          if (!isWatchId(params.viewId)) throw new DomainRpcError('invalid_params', 'A view id is required')
          return await browsers.hold(caller, threadId, params.viewId, holdRequest(params.request))
        case 'browser.view.resume':
          if (!isWatchId(params.viewId)) throw new DomainRpcError('invalid_params', 'A view id is required')
          if (!isHoldId(params.holdId)) throw new DomainRpcError('invalid_params', 'A hold id is required')
          if (!isRequestId(params.requestId)) throw new DomainRpcError('invalid_params', 'An ask id is required')
          if (!browsers.resume) throw new DomainRpcError('unsupported', "This computer can't let its agents go on from here.")
          return await browsers.resume(caller, threadId, params.viewId, params.holdId, params.requestId)
        case 'browser.view.tab':
          if (!isWatchId(params.viewId)) throw new DomainRpcError('invalid_params', 'A view id is required')
          return await browsers.tab(caller, threadId, params.viewId, threadTabRequest(params.request))
        case 'browser.view.send':
          if (!isWatchId(params.viewId)) throw new DomainRpcError('invalid_params', 'A view id is required')
          if (!isHoldId(params.holdId)) throw new DomainRpcError('invalid_params', 'A hold id is required')
          return await browsers.send(caller, threadId, params.viewId, params.holdId, checkedInputs(params.inputs))
        case 'browser.view.files': {
          if (!isWatchId(params.viewId)) throw new DomainRpcError('invalid_params', 'A view id is required')
          if (!isHoldId(params.holdId)) throw new DomainRpcError('invalid_params', 'A hold id is required')
          // Checked as a message's files are (count, size, types, bytes), and against the browser: the hold is this
          // device's, as for its input, and the page asks for that many files now. Only then are they kept in the thread's
          // attachment folder under their own names, which the page sees, and the browser checks again as it answers the
          // token. A refusal takes the files back off the disk, and so does a token that goes unused.
          // The picker the person saw when their dialog opened: checked before anything is kept, and again as it answers.
          if (params.chooserId !== undefined && !(Number.isSafeInteger(params.chooserId) && (params.chooserId as number) >= 1)) throw new DomainRpcError('invalid_params', 'A picker id is a whole number')
          const picker = typeof params.chooserId === 'number' ? { chooser: params.chooserId } : {}
          const checked = checkThreadFiles(params[ROUTED_FILES_KEY])
          browsers.checkFiles(caller, threadId, params.viewId, params.holdId, checked.length, picker)
          const kept = await keepThreadFiles(threadId, checked, { keepNames: true })
          try {
            return await browsers.chooseFiles(caller, threadId, params.viewId, params.holdId, kept.entries.map((entry) => entry.path), kept.discard, picker)
          } catch (error) {
            await kept.discard()
            throw error
          }
        }
        default:
          throw new DomainRpcError('invalid_params', `${method} is not a browser call.`)
      }
    } catch (error) {
      throw error instanceof DomainRpcError ? error : asDomainError(error)
    }
  }

  /** The thread, project and secondary ids the call names are this profile's, and the thread's. */
  /**
   * A bot's terminal is the computer's that opened it, and no other's: bots' ids are the callers' own, so two computers
   * naming the same id never reach each other's shells, nor one a person here opened.
   */
  private openedBy(node: NodeId, ptyId: string): boolean {
    return this.terminals.holderOf(ptyId)?.node === node
  }

  private async assertOwned(
    node: NodeId,
    method: string,
    row: RoutedRow,
    params: Record<string, unknown>
  ): Promise<void> {
    const { services } = this.options
    const threadKey = row.threadIds?.[0] ?? 'threadId'
    const threadId = params[threadKey]
    // Absent, private, below a private one, or a personal bot's: each answers the same `not_found`, listed, in the trash
    // or being deleted alike. Trash and deletion detail go only to a caller that could see the thread.
    const see = otherComputersSee(services.threads)
    const known = (id: string): boolean => {
      if (this.sharedThread(id)) return true
      // A trashed thread is not listed, but its inventory can be read; a hidden one stays unknown.
      if (method !== 'threads.inventory') return false
      return Boolean(services.threads.lifecycleStore?.get(id)) && see(id)
    }
    if (typeof threadId === 'string' && !known(threadId)) {
      // As this computer's own read says it: a thread whose delete is under way (not yet purged) may still be put back,
      // so a window showing it waits instead of leaving it. A hidden one stays unknown.
      const record = method === 'threads.get' ? services.threads.lifecycleStore?.get(threadId) : undefined
      const deleting = Boolean(record) && record!.state !== 'active' && record!.state !== 'purged' && see(threadId)
      throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId, ...(deleting ? { deleting: true } : {}) })
    }
    // Every other thread the call names must be one another computer may see as well.
    for (const key of row.threadIds?.slice(1) ?? []) {
      const other = params[key]
      if (typeof other === 'string' && services.threads.getThread(other) && !this.sharedThread(other))
        throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId: other })
    }
    const projectId = params.projectId
    if (typeof projectId === 'string' && !services.projects.getProject(projectId))
      throw new DomainRpcError('project_not_found', 'Project not found', { projectId })
    // A folder call on a thread without a folder has nothing to read or change; say so instead of failing inside Git.
    // A save names its thread only, but it needs the thread's folder just the same.
    if (
      (row.target === 'folder' || method === 'files.write' || method === 'files.save') &&
      typeof threadId === 'string' &&
      !resolveThreadProjectPath(services.projects, services.threads, threadId)
    )
      throw new DomainRpcError(
        'thread_has_no_folder',
        'This thread has no folder on this computer.',
        { threadId }
      )
    if (
      typeof params.originThreadId === 'string' &&
      !this.sharedThread(params.originThreadId)
    )
      throw new DomainRpcError('thread_not_found', 'Thread not found', {
        threadId: params.originThreadId
      })
    // What a secondary id must belong to: the thread, or on a bot's row the bot's terminals (`botTerminalOwner`).
    const owner = row.target === 'bot' ? botTerminalOwner(String(params.botId)) : threadId
    for (const [key, kind] of Object.entries(row.owned ?? {})) {
      const id = params[key]
      if (typeof id !== 'string' || kind === 'thread') continue
      if (typeof owner !== 'string') throw new NetError('bad_request')
      if (!(await this.belongs(kind, id, owner))) throw notFoundFor(kind, id, owner)
      if (row.target === 'bot' && kind === 'pty' && !this.openedBy(node, id)) throw notFoundFor(kind, id, owner)
    }
    if (method.startsWith('scheduled.') || Object.hasOwn(ROUTED_JOB_ID_KEYS, method)) this.assertAutomation(method, params)
    if (Object.hasOwn(ROUTED_INBOX_ID_KEYS, method)) this.assertInboxEntry(method, params)
  }

  /**
   * Resolve, calibrate or remove a Tuning note from another computer: only for a run (or a note) of an automation that
   * computer may see, the same rule as the inbox it is given (`automationInboxForComputer`). Anything else is gone.
   */
  private assertInboxEntry(method: string, params: Record<string, unknown>): void {
    const { services } = this.options
    const key = ROUTED_INBOX_ID_KEYS[method]
    const id = key ? params[key] : undefined
    if (key === 'noteId') {
      if (typeof id !== 'string' || !services.inboxNoteShared(id)) throw new DomainRpcError('note_not_found', 'This note is gone.', { noteId: id })
      return
    }
    if (typeof id !== 'string' || !services.inboxRunShared(id)) throw new DomainRpcError('run_not_found', 'This run is gone.', { runId: id })
  }

  /**
   * An automation another computer adds, edits or acts on here: one it may see (no bot's, none of a private
   * thread), in a thread it may see and a project of this profile. What only this computer picks stays here: a
   * saved agent (its definitions are edited where they are kept) and a thread's own worktree (a folder of this disk).
   */
  private assertAutomation(method: string, params: Record<string, unknown>): void {
    const { services } = this.options
    const isPrivate = privateThreadOf(services.threads)
    const key = Object.hasOwn(ROUTED_JOB_ID_KEYS, method) ? ROUTED_JOB_ID_KEYS[method] : undefined
    if (key) {
      const id = params[key]
      const job = typeof id === 'string' ? services.scheduled.getJob(id) : null
      if (!job || !jobSharedWithComputers(job, isPrivate))
        throw new DomainRpcError('job_not_found', 'This automation is gone.', { id })
    }
    const fields = method === 'scheduled.create' ? params.input : method === 'scheduled.update' ? params.patch : undefined
    if (!isPlainObject(fields)) return
    if (typeof fields.threadId === 'string' && (isPrivate(fields.threadId) || !this.sharedThread(fields.threadId)))
      throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId: fields.threadId })
    // The pull request it wakes on is a thread too: one it may not see is not found, the same as an output thread.
    const watched = isPlainObject(fields.threadEvent) ? fields.threadEvent.threadId : undefined
    if (typeof watched === 'string' && (isPrivate(watched) || !this.sharedThread(watched)))
      throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId: watched })
    if (typeof fields.projectId === 'string' && !services.projects.getProject(fields.projectId))
      throw new DomainRpcError('project_not_found', 'Project not found', { projectId: fields.projectId })
    if (fields.agent !== undefined && fields.agent !== null)
      throw new DomainRpcError('job_refused', 'A saved agent is picked on the computer that keeps it.')
    if (isPlainObject(fields.workspace) && fields.workspace.kind === 'worktree')
      throw new DomainRpcError('job_refused', 'A thread’s worktree is picked on the computer that has it.')
  }

  private async belongs(
    kind: 'question' | 'run' | 'workflowRun' | 'pty',
    id: string,
    threadId: string
  ): Promise<boolean> {
    const { services } = this.options
    switch (kind) {
      case 'question':
        // A saved request that was already settled still names its thread, so the caller learns who answered first.
        return services.questions.getRequest(id)?.threadId === threadId
      case 'run':
        return services.runEngine.getRun(id)?.threadId === threadId
      case 'pty': {
        const found = services.ptyManager.lookup(id)
        return found.alive && found.threadId === threadId
      }
      case 'workflowRun':
        try {
          return (
            (
              await services.platform.workflowRuns.runtime.get(id, {
                profileId: services.profileId
              })
            ).manifest.threadId === threadId
          )
        } catch {
          return false
        }
    }
  }

  /** Devices the owner was told about in this run, so the audit is read once for each. */
  private readonly toldFirstUse = new Set<NodeId>()

  private async dispatch(
    method: string,
    row: RoutedRow,
    params: Record<string, unknown>,
    context: RpcContext,
    head?: { stream: string; epoch: number; seq: number },
    slot?: TerminalClaim
  ): Promise<unknown> {
    const { services } = this.options
    const forwarded: Record<string, unknown> = { ...params }
    for (const key of row.routeOnly ?? []) delete forwarded[key]
    // A domain method is bound to the profile by the connection; the caller never names it.
    if (row.via === 'domain') forwarded.profileId = services.profileId
    // A routed send returns once the turn is admitted, however long the turn runs.
    if (method === 'orchestrator.send') forwarded.await = 'ack'
    if (row.via === 'backend') {
      // `routed.usage.history` names its provider filter `provider` so it does not collide with `ROUTED_AGENT_KEY`.
      if (method === 'usage.history' && forwarded.provider !== undefined) {
        forwarded.agent = forwarded.provider
        delete forwarded.provider
      }
      // The backend answers without the request barrier of the protocol handlers; hold it here.
      const result = await services.runOwnedRequest(routedNetMethod(method), () =>
        this.backend.execute(method as BridgeOrdinaryMethod, forwarded, {
          node: context.caller.node
        })
      )
      if (method !== 'projects.open' && method !== 'projects.setPath') return result
      // A folder the backend will not register answers `{ ok: false, error }` inside a successful result so a
      // phone sees the reason; here it is a refusal like any other.
      const opened = result as { ok?: boolean; error?: string; project?: unknown }
      if (opened.ok === false)
        throw new DomainRpcError(
          'project_refused',
          opened.error ?? 'That folder cannot be opened from another computer.'
        )
      return { project: opened.project }
    }
    // Shaped before it is serialized: a long thread is larger than a whole snapshot may be.
    return mmsJson(
      this.shape(
        method,
        await dispatchMethod(this.handlerContext(context, slot), method, forwarded),
        head
      )
    )
  }

  /**
   * The connection a routed call runs with: a person on another of the user's computers. It is never
   * `gui` (so nothing meant for a window on this computer, such as direct saves, opens to it), holds
   * the capability a `/workflow` command needs, and carries the computer's limit for turns and rules.
   */
  private handlerContext(context: RpcContext, slot?: TerminalClaim): HandlerContext {
    const { services, policy, connectionEvent } = this.options
    const node = context.caller.node
    const connection: DomainConnectionContext = {
      // One id per computer: the Git action it starts can be cancelled by it, and by no other.
      id: `bridge:${node}`,
      binding: { profileId: services.profileId, epoch: 1 },
      capabilities: new Set([WORKFLOW_RUN_CAPABILITY, GIT_OPERATIONS_CAPABILITY]),
      // The call itself: it ends when the computer cancels, the deadline passes or its session closes.
      lifetime: context.signal,
      clientType: 'bridge',
      bridgeCaller: {
        node,
        user: context.caller.user,
        maxPermissionMode: policy.get(node).maxPermissionMode,
        ...(accessPresetOf(policy.get(node)) === 'full' ? { fullControl: true } : {}),
        // A terminal is the device's from the moment its shell exists, so a block that lands while it starts catches it.
        ...(slot ? { onTerminalCreated: (ptyId: string) => slot.created(ptyId) } : {})
      },
      ...(connectionEvent
        ? {
            emitConnectionEvent: (
              type: ProtocolConnectionEventType,
              data: unknown,
              signal?: AbortSignal
            ) => connectionEvent({ node }, type, data, signal)
          }
        : {})
    }
    return {
      mms: services,
      connection,
      globalSequence: () => services.protocolSequence(),
      // What a handler announces reaches the windows on this computer, as if one of them had asked.
      emitEvent: (type, data, threadId) =>
        services.events.emit({
          channel: 'protocol:event',
          data: { type, data, ...(threadId ? { threadId } : {}) }
        })
    }
  }
}

const byteLength = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? '')

function withoutLocalLists(method: string, result: unknown): unknown {
  if (!isPlainObject(result)) return result
  const kept: Record<string, unknown> = { ...result }
  for (const key of ROUTED_LOCAL_LIST_FIELDS) delete kept[key]
  if (method.startsWith('queue.')) delete kept[ROUTED_QUEUE_LIST_FIELD]
  return kept
}

function notFoundFor(
  kind: 'question' | 'run' | 'workflowRun' | 'pty',
  id: string,
  threadId: string
): DomainRpcError {
  const what = kind === 'question' ? 'request' : kind === 'workflowRun' ? 'workflow run' : kind
  return new DomainRpcError(
    kind === 'question' ? 'request_not_found' : kind === 'pty' ? 'pty_not_found' : 'run_not_found',
    `No such ${what} in this thread`,
    { id, threadId }
  )
}

/**
 * The refusal an error stands for, as the owner's own window would be told it. The errors a handler
 * raises on purpose; anything else (a bug, a failed disk write) is not one, and leaves the outcome unknown.
 */
export function refusalOf(error: unknown): RoutedRefusal | undefined {
  let shaped: AppError | undefined
  if (error instanceof DomainRpcError)
    shaped = knownAppError({ code: error.code, message: error.message, details: error.details })
  else if (error instanceof CommandRejection)
    shaped = knownAppError({ code: error.reason, message: error.message })
  else if (error instanceof QueueConflictError)
    shaped = knownAppError({ code: error.code, message: error.message, details: error.details })
  else if (error instanceof QueueValidationError)
    shaped = knownAppError({ code: 'queue_change_refused', message: error.message })
  else if (error instanceof AppError) shaped = error
  if (!shaped) return undefined
  const { code, message, details } = serializeAppError(shaped)
  return { code, message, ...(details === undefined ? {} : { details }) }
}

/** A hold's numbered inputs, as the browser takes them; anything else is the caller's mistake (`invalid_params`). */
function checkedInputs(value: unknown): ReturnType<typeof sentInputs> {
  try {
    return sentInputs(value)
  } catch (error) {
    if (error instanceof DomainRpcError) throw error
    throw new DomainRpcError('invalid_params', error instanceof Error ? error.message : String(error))
  }
}

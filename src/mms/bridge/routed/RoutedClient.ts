import { ACCESS_VERSION } from '../../../shared/access'
import { NetError, newId, type NodeId, type RpcId } from '../../../shared/net'
import { busyError } from '../../../shared/net/busy'
import { COMPUTER_GROUP_CHANGES, COMPUTER_GROUP_METHODS, COMPUTER_RESPONDER_METHODS, type ComputerGroupMethod, type ComputerResponderMethod } from '../../../shared/bridge/computerGroups'
import {
  ROUTED_AGENT_KEY,
  ROUTED_RUN_WAIT_DEADLINE_MS,
  ROUTED_LARGE_READS_PER_CALLER,
  ROUTED_METHODS,
  ROUTED_REPLY_BLOB_VERSION,
  ROUTED_STAGE_PART_BYTES,
  ROUTED_STAGED_KEY,
  isRoutedLargeRead,
  isRoutedPagedReply,
  isRoutedReply,
  routedKeysAt,
  routedNetMethod,
  type RoutedPage,
  type RoutedPaged,
  type RoutedReply,
  type RoutedRow,
} from '../../../shared/bridge/routed'
import { qualifyRoutedResult } from '../../../shared/bridge/routedIds'
import { ROUTED_FILES_KEY, ROUTED_VIDEO_FILES_SINCE, threadFilesHaveVideo } from '../../../shared/bridge/threadFiles'
import { isBotFileAccessRefusalReason } from '../../../shared/bots/personal/fileAccess'
import { REMOTE_BOT_LARGE_FILE_BYTES } from '../../../shared/bots/personal/remoteFiles'
import { CLONE_TIMEOUT_MS } from '../../../shared/sourceControl'
import { engineLimits } from '../../netEngine/limits'
import type { LiveSubject } from '../../../shared/bridge/live'
import { LiveReader, type LiveReaderOptions } from '../../../shared/bridge/liveReader'
import type { ComputerStatus } from '../../../shared/netEngine/computerStatus'
import type { BridgeClient } from '../peers'
import { remoteCallWait, remoteCallWaiting, timeRemoteCall } from '../../diagnostics/remoteCallTiming'
import { DomainRpcError } from '../../protocol/domainRegistry'
import {
  computerConnecting,
  computerOffline,
  computerOutdated,
  isLinkLoss,
  isUnresponsive,
  mayHaveHappened,
  pairingGone,
  refusalError,
  statusRefusal,
  stoppedAnswering,
  translateNetError,
  type ComputerRef,
  type PairingGone
} from './computerErrors'
import { readPagedReply } from './pages'
import { uploadInParts } from './stager'
import { sendIdOf, sendWithValues, valueOfBytes, type SendDeps, type SendValue } from './sendUpload'

/** A value larger than this goes ahead of the call as a staged value instead of inside it. */
export const ROUTED_INLINE_MAX_BYTES = 48 * 1024
/**
 * The calls that add a message to a thread. To one thread on one computer they go in the order they were made: each
 * waits until the one before it was answered (a message with images takes as long as its upload), so a short message
 * never overtakes a long one. Other threads do not wait.
 */
const ORDERED_SENDS: ReadonlySet<string> = new Set(['orchestrator.send', 'orchestrator.steer', 'queue.enqueue', 'orchestrator.answerQuestions'])
/** The first wait before a read refused as busy is asked again; each further refusal doubles it, up to 4 s. */
const BUSY_RETRY_FIRST_MS = 250
/** How long a call waits for a lost link to come back before it gives up with "offline". */
const RECONNECT_WINDOW_MS = 30_000
/** Deadlines of a call: most are quick, a Git action or a publish can run for minutes. */
const DEFAULT_DEADLINE_MS = 60_000
const LONG_DEADLINE_MS = 10 * 60_000
const LONG_METHODS = new Set([
  'git.push',
  'git.pull',
  'git.fetch',
  'git.commit',
  'git.checkout',
  'publish.start',
  'pullRequests.create',
  'pullRequests.draft',
  'pullRequests.merge',
  'actions.undoLatest',
  'actions.redo',
  'actions.revertCode',
  'workspace.restore',
  'workspace.discardPendingChanges',
  // They download a package there.
  'extensions.install',
  'extensions.update'
])

export interface RoutedClientDeps {
  /** An open session with `node`; throws `peer_offline` when there is none. */
  session(node: NodeId): BridgeClient
  /**
   * The computer's one status (`shared/netEngine/computerStatus.ts`), the only gate of a call: undefined for a computer
   * without one (a v1 device), whose session is asked for as it is.
   */
  status?(node: NodeId): ComputerStatus | undefined
  /** Why the pairing `node` can never serve again, so no call waits for its link; undefined while it may. */
  gone?(node: NodeId): PairingGone | undefined
  /**
   * Settles at the next change of whether `node` can be reached (its status), or when `signal` aborts: a call waiting
   * for a computer listens here instead of asking again on a timer (`PeerDirectory.nextChange`).
   */
  changed(node: NodeId, signal: AbortSignal): Promise<void>
  computer(node: NodeId): ComputerRef
  /**
   * Reads a durable result the owner sent as an artifact (a result over a reply's size) and answers the reply it
   * holds. `method` is the owner's method name. Without it such a reply is unreadable.
   */
  resolveArtifact?(
    node: NodeId,
    session: BridgeClient,
    value: unknown,
    rpc: RpcId,
    method: string,
    signal: AbortSignal
  ): Promise<unknown>
  /** Ends every wait when the profile closes. */
  signal: AbortSignal
  delay?: (ms: number, signal: AbortSignal) => Promise<void>
}

export interface RoutedCallOptions {
  /** The request id of the caller: a retry of the same request reaches the same execution. */
  idem?: string
  signal?: AbortSignal
  /** Reports what the owner sends while the call runs. */
  onProgress?: (data: unknown) => void
  /** Send at most once: no busy retry and no reconnect retry (a thread browser's hold and input from a window here). */
  noRetry?: boolean
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

/** A key press or a resize that is not answered in this long is not worth waiting for: a terminal's next input would queue behind it. */
const SEQUENCED_DEADLINE_MS = 15_000
/**
 * A change to a queued message, or a question about one, is quick there. Its row waits for the answer, so it is short:
 * with the wait for a lost link it still ends before the window's own request does, and says which computer it was.
 */
const QUEUE_DEADLINE_MS = 15_000
const QUEUE_METHODS = new Set(['queue.list', 'queue.remove', 'queue.reorder', 'queue.edit', 'queue.promoteToSteer', 'queue.resolveUncertain', 'orchestrator.sendAccepted'])
const deadlineOf = (method: string): number =>
  ROUTED_METHODS[method]?.sequenced
    ? SEQUENCED_DEADLINE_MS
    : QUEUE_METHODS.has(method)
      ? QUEUE_DEADLINE_MS
    : method === 'runs.wait'
      ? ROUTED_RUN_WAIT_DEADLINE_MS
    // A clone takes as long as its download; the computer that clones stops one that goes silent.
    : method === 'sourceControl.clone'
      ? CLONE_TIMEOUT_MS
    : LONG_METHODS.has(method)
      ? LONG_DEADLINE_MS
      : DEFAULT_DEADLINE_MS
/** The longest a call takes in all: its own deadline and the wait for a link that went. */
const totalMs = (method: string): number => deadlineOf(method) + RECONNECT_WINDOW_MS
const timedOut = (computer: ComputerRef): DomainRpcError =>
  new DomainRpcError('deadline_exceeded', `${computer.name} did not answer in time.`, {
    node: computer.node,
    name: computer.name
  })

const sizeOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? '')

/**
 * How one call goes over the wire: the Net method it is sent as, whether it is a write (a retry finds the first
 * execution by its request id, never runs it twice), its deadline, and whether its reply is a routed envelope
 * (`{ ok, result }`, a routed row's) or the result itself (a bot's, which refuses with a Net error).
 */
interface Wire {
  net: string
  durable: boolean
  deadlineMs: number
  enveloped: boolean
  /** Send at most once: no busy retry and no reconnect retry (ephemeral calls such as browser view/control). */
  noRetry?: boolean
}

export interface BotCallOptions extends RoutedCallOptions {
  /** Whether the call changes something: sent once, and found again by its request id after a lost reply. */
  write: boolean
  /** Send at most once with no busy retry and no reconnect retry (ephemeral calls such as browser view/control). */
  noRetry?: boolean
  /** The call's own deadline; a lost link adds its wait for the link to come back. Default one minute. */
  deadlineMs?: number
}

/**
 * The calling side of the routed API: one call to one computer. It sends only the keys the owner's
 * version of the row knows, stages values that do not fit a request, follows a paged reply to the
 * end, and finds the outcome of a call whose reply was lost (the same request id, never a fresh one).
 * Every failure it raises is a `DomainRpcError` a window can show.
 */
/** What a computer's `net.info` says of the methods it takes. */
interface PeerVersions {
  routed: Record<string, number>
  bots?: Record<string, number>
  /** A paged reply may be read whole on the bulk lane (`replyBlob`). */
  replyBlob?: boolean
  /** It takes the devices a call's work came from (`ACCESS_VERSION`). */
  takesStarters?: boolean
}

function versionsIn(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, number> = {}
  for (const [method, version] of Object.entries(value)) if (Number.isSafeInteger(version)) out[method] = version as number
  return out
}

export class RoutedClient {
  private readonly infoCache = new WeakMap<BridgeClient, Promise<PeerVersions | undefined>>()
  private readonly large = new Map<NodeId, { running: number; waiting: Array<() => void> }>()
  /** The last message call to each thread of each computer (`ORDERED_SENDS`): the next one waits for it. */
  private readonly lastSend = new Map<string, Promise<void>>()
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>

  /** The devices the work behind this client's calls came from, by what every computer knows them by (`forWork`). */
  private readonly startedFrom?: () => readonly string[]

  constructor(private readonly deps: RoutedClientDeps) {
    this.sleep = deps.delay ?? delay
  }

  /**
   * This client for a piece of work: the same sessions, order and limits, and every call names the devices `startedFrom`
   * answers when it is made, so the other computer gives it no more than each of them may have there.
   */
  forWork(startedFrom: () => readonly string[]): RoutedClient {
    return Object.create(this, { startedFrom: { value: startedFrom } }) as RoutedClient
  }

  /** `params` with the devices the work came from. A computer that would not look at them is sent nothing. */
  private async withStarters(node: NodeId, session: BridgeClient, computer: ComputerRef, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const startedFrom = this.startedFrom?.()
    if (!startedFrom?.length) return params
    if (!(await this.guard(node, session, computer, () => this.info(node, session)))?.takesStarters) throw computerOutdated(computer, method, 'startedFrom')
    return { ...params, startedFrom }
  }

  /**
   * The versions of the routed rows `node` accepts; undefined for a computer from before the API. `signal` ends only this
   * caller's wait: the question goes on for whoever else asked it over this session.
   */
  async versions(node: NodeId, session?: BridgeClient, signal?: AbortSignal): Promise<Record<string, number> | undefined> {
    const over = session ?? (await this.sessionFor(node, this.deps.computer(node), signal))
    return (await (signal ? this.infoWithSignal(node, over, signal) : this.info(node, over)))?.routed
  }

  /**
   * The versions of the bot methods `node` offers other devices (`net.info`'s `bots`); undefined for a computer from
   * before it said them, which has none of the methods added since.
   */
  async botVersions(node: NodeId, session?: BridgeClient): Promise<Record<string, number> | undefined> {
    return timeRemoteCall({ to: node, method: 'net.info' }, async () =>
      (await this.info(node, session ?? (await this.sessionFor(node, this.deps.computer(node)))))?.bots)
  }

  /**
   * The session with `node` for a caller that sends its own requests on it (the Bridge Hub), through the same status
   * gate as every routed call (`sessionFor`).
   */
  reach(node: NodeId, signal?: AbortSignal): Promise<BridgeClient> {
    return this.sessionFor(node, this.deps.computer(node), signal)
  }

  /** What an error a request to `node` failed with on its way means for the person, as a routed call is told it. */
  explain(error: unknown, node: NodeId, method: string): unknown {
    return translateNetError(error, this.deps.computer(node), method) ?? error
  }

  private info(node: NodeId, session: BridgeClient): Promise<PeerVersions | undefined> {
    let held = this.infoCache.get(session)
    if (!held) {
      held = (async () => {
        try {
          const info = (await session.rpc('net.info', {}, {
            id: newId('rpc'),
            deadlineMs: 10_000,
            signal: this.deps.signal
          })) as { routed?: unknown; bots?: unknown; replyBlob?: unknown; access?: unknown } | null
          const routed = versionsIn(info?.routed)
          return routed
            ? {
                routed,
                bots: versionsIn(info?.bots),
                ...(Number.isSafeInteger(info?.replyBlob) && (info!.replyBlob as number) >= ROUTED_REPLY_BLOB_VERSION ? { replyBlob: true } : {}),
                takesStarters: Number(info?.access) >= ACCESS_VERSION
              }
            : undefined
        } catch (error) {
          // A computer from before `net.info` answers `forbidden`: it has none of the API.
          if (error instanceof NetError && error.code === 'forbidden') return undefined
          throw error
        }
      })()
      this.infoCache.set(session, held)
      held.catch(() => this.infoCache.delete(session))
    }
    return remoteCallWaiting('versions', () => held)
  }

  /** The keys of a call that the owner's version of the row accepts, asked over `session`; the first it does not know, or undefined. */
  private async unsupportedKey(
    node: NodeId,
    session: BridgeClient,
    method: string,
    row: RoutedRow,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<{ outdated: boolean; key?: string }> {
    const versions = await this.versions(node, session, signal)
    const version = versions?.[method]
    if (version === undefined) return { outdated: true }
    const known = new Set(routedKeysAt(row, version))
    for (const [key, value] of Object.entries(params))
      if (value !== undefined && !known.has(key)) return { outdated: true, key }
    // The owner knows `files` but not videos in it: it would refuse them only after they were uploaded.
    const videoSince = (ROUTED_VIDEO_FILES_SINCE as Readonly<Record<string, number>>)[method]
    if (videoSince !== undefined && version < videoSince && threadFilesHaveVideo(params[ROUTED_FILES_KEY]))
      return { outdated: true, key: ROUTED_FILES_KEY }
    return { outdated: false }
  }

  /**
   * The versions `node` advertises, read like a call: a computer that cannot be asked fails with what a person would
   * see (offline, outdated), never with a bare transport error. Gated on its status as a call is, and read once per
   * session: a later read answers what the first one learned. `signal` ends only this caller's wait for the computer.
   */
  async versionsOrRefusal(node: NodeId, signal?: AbortSignal): Promise<Record<string, number> | undefined> {
    return timeRemoteCall({ to: node, method: 'net.info' }, async () => {
      const computer = this.deps.computer(node)
      const session = await this.sessionFor(node, computer, signal)
      return this.guard(node, session, computer, () => this.versions(node, session))
    })
  }

  private async infoWithSignal(node: NodeId, session: BridgeClient, signal: AbortSignal): Promise<PeerVersions | undefined> {
    if (signal.aborted) {
      throw (signal.reason as { name?: string } | undefined)?.name === 'TimeoutError'
        ? timedOut(this.deps.computer(node))
        : new DomainRpcError('cancelled', 'The request was cancelled.')
    }
    return new Promise<PeerVersions | undefined>((resolve, reject) => {
      const onAbort = (): void => {
        reject(
          (signal.reason as { name?: string } | undefined)?.name === 'TimeoutError'
            ? timedOut(this.deps.computer(node))
            : new DomainRpcError('cancelled', 'The request was cancelled.')
        )
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.info(node, session).then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        }
      )
    })
  }

  /**
   * Checks whether an online same-account computer offers `groups.computer.personal.list` in `net.info`'s `routed` map.
   * Never waits on an offline or connecting computer, and honors the caller's bounded `signal`.
   */
  async computerGroupVersion(node: NodeId, signal?: AbortSignal): Promise<number | undefined> {
    const computer = this.deps.computer(node)
    const status = this.deps.status?.(node)
    if (status && (status.kind === 'connecting' || statusRefusal(status, computer))) return undefined
    let session: BridgeClient
    try {
      session = this.deps.session(node)
    } catch {
      return undefined
    }
    const asked = signal ? AbortSignal.any([this.deps.signal, signal]) : this.deps.signal
    const read = () => this.guard(node, session, computer, () => this.infoWithSignal(node, session, asked))
    const versions = await read()
    const offered = versions?.routed?.['groups.computer.personal.list']
    if (offered !== undefined || asked.aborted) return offered
    // What B offers can change while connected (access given there, or its Groups client ready later): a remembered
    // "not offered" is asked once more instead of lasting until they reconnect.
    this.infoCache.delete(session)
    return (await read())?.routed?.['groups.computer.personal.list']
  }

  /**
   * Calls a same-account computer Group method (`COMPUTER_GROUP_METHODS`, `COMPUTER_RESPONDER_METHODS`) without going through
   * `ROUTED_METHODS` or the 30s reconnect loop: the asking-side store owns durable retry with the exact same `opId`.
   * Returns the raw `RoutedReply` envelope so callers handle `not_in_group` / `not_available` directly.
   */
  async callComputerGroup(
    node: NodeId,
    method: ComputerGroupMethod | ComputerResponderMethod,
    params: Record<string, unknown>,
    options: { deadlineMs?: number; signal?: AbortSignal } = {}
  ): Promise<RoutedReply> {
    if (!([...COMPUTER_GROUP_METHODS, ...COMPUTER_RESPONDER_METHODS] as string[]).includes(method))
      throw new DomainRpcError('not_available_remotely', `${method} is not available from another computer.`)
    const computer = this.deps.computer(node)
    const status = this.deps.status?.(node)
    const refused = status && statusRefusal(status, computer)
    if (refused) throw refused
    if (status?.kind === 'connecting') throw computerOffline(computer)
    let session: BridgeClient
    try {
      session = this.deps.session(node)
    } catch (error) {
      throw translateNetError(error, computer, method) ?? error
    }
    const deadlineMs = options.deadlineMs ?? 15_000
    const asked = AbortSignal.any([
      this.deps.signal,
      ...(options.signal ? [options.signal] : []),
      AbortSignal.timeout(deadlineMs)
    ])
    const offers = async () =>
      ((await this.guard(node, session, computer, () => this.infoWithSignal(node, session, asked)))?.routed?.[method] ?? 0) >= 1
    const setsBot = COMPUTER_GROUP_CHANGES.has(method) && (COMPUTER_RESPONDER_METHODS as readonly string[]).includes(method)
    // Before a change it is asked anew: a refusal of one that was sent leaves open whether it was done.
    if (setsBot) this.infoCache.delete(session)
    let offered = await offers()
    if (!offered && !setsBot) {
      // What it offers is read once for each connection, but these come with access given there meanwhile. Asked once more.
      this.infoCache.delete(session)
      offered = await offers()
    }
    if (!offered)
      return { ok: false, error: { code: 'not_available', message: 'This request is unavailable.' } }
    const adds = COMPUTER_GROUP_CHANGES.has(method)
    try {
      const reply = await session.rpc(routedNetMethod(method), params, {
        id: newId('rpc'),
        deadlineMs,
        signal: asked
      })
      if (!isRoutedReply(reply)) throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable reply.')
      return reply
    } catch (error) {
      if (this.deps.signal.aborted) throw new DomainRpcError('cancelled', 'Mousse is shutting down.')
      if (asked.aborted) throw adds ? mayHaveHappened(computer, method) : timedOut(computer)
      if (error instanceof NetError && error.code === 'deadline_exceeded')
        throw adds ? mayHaveHappened(computer, method) : timedOut(computer)
      if (isUnresponsive(error)) throw adds ? mayHaveHappened(computer, method) : stoppedAnswering(computer)
      if (isLinkLoss(error) || session.state() !== 'open')
        throw adds ? mayHaveHappened(computer, method) : this.away(node, computer)
      // Access that ends while a bot is set up there replaces the answer with a refusal: it may be done all the same.
      if (setsBot) throw mayHaveHappened(computer, method)
      throw translateNetError(error, computer, method) ?? error
    }
  }

  /** Whether a call to `node` goes out now: its status is not a refusal and a session is open. Asks nothing of it. */
  reachable(node: NodeId): boolean {
    const status = this.deps.status?.(node)
    // A computer that is connecting is on its way: a copy on disk is shown while it does.
    if (status?.kind === 'connecting') return true
    if (status && statusRefusal(status, this.deps.computer(node))) return false
    try {
      this.deps.session(node)
      return true
    } catch {
      return false
    }
  }

  /** The name a person knows `node` by. */
  nameOf(node: NodeId): string {
    return this.deps.computer(node).name
  }

  /** Runs one routed row on `node` and returns its result, or throws what the person should see. */
  async call(
    node: NodeId,
    method: string,
    given: Record<string, unknown>,
    options: RoutedCallOptions = {}
  ): Promise<unknown> {
    const row = ROUTED_METHODS[method]
    if (!row) throw new DomainRpcError('not_available_remotely', `${method} is not available from another computer.`)
    // A wait for a run is as long as the run, whatever its deadline.
    const long = method === 'runs.wait' || deadlineOf(method) > DEFAULT_DEADLINE_MS
    return timeRemoteCall({ to: node, method, threadId: given.threadId, botId: given.botId, write: !!row.durable, long }, () =>
      this.callRow(node, method, row, given, options))
  }

  private async callRow(
    node: NodeId,
    method: string,
    row: RoutedRow,
    given: Record<string, unknown>,
    options: RoutedCallOptions
  ): Promise<unknown> {
    const computer = this.deps.computer(node)
    let session = await this.sessionFor(node, computer, options.signal)
    const params = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined))
    const supports = () => this.unsupportedKey(node, session, method, row, params, options.signal)
    let verdict = await this.guard(node, session, computer, () =>
      supports().catch((error: unknown) => {
        const lost = (isLinkLoss(error) || session.state() !== 'open') && !isUnresponsive(error)
        if (!lost || this.deps.gone?.(node) || this.deps.signal.aborted || options.signal?.aborted) throw error
        return undefined
      })
    )
    if (!verdict) {
      // Two computers that just connected keep one of their connections and close the other. Nothing of the call was sent
      // yet, so it goes on over the one that stays, once. A computer that is really away is offline here as before.
      session = await this.sessionFor(node, computer, options.signal)
      verdict = await this.guard(node, session, computer, supports)
    }
    if (verdict.outdated) throw computerOutdated(computer, method, verdict.key)
    // The window that asked closing (or giving up) and the profile closing end the whole call.
    const asked = AbortSignal.any([this.deps.signal, ...(options.signal ? [options.signal] : [])])
    const reply = await this.inOrder(node, method, params, asked, async () => {
      const big = (row.stageable ?? []).filter((key) => params[key] !== undefined && sizeOf(params[key]) > ROUTED_INLINE_MAX_BYTES)
      // Values too large for the request can travel as one send: their bytes arrive first, then the call names them.
      // This gives a marked call the same stage IDs on every retry, including over a v1 link.
      if (big.length && (session.putStaged || params[ROUTED_AGENT_KEY] !== undefined)) {
        await this.requireSendUpload(node, session, computer, method, row)
        return this.sendWithValues(node, computer, method, row, params, big, options, asked)
      }
      // Without a bulk lane, upload each value in parts over routed RPCs.
      const sent = big.length ? await remoteCallWaiting('upload', () => this.stageLarge(node, session, computer, method, row, params, big, asked)) : params
      return this.callOnce(node, computer, method, row, sent, options, asked)
    })
    // The ids in a refusal's details are the owner's own; they are named as the results are.
    if (!reply.ok)
      throw refusalError(reply.error, (value) => (value === undefined ? value : qualifyRoutedResult('error', value, { node })))
    return reply.result
  }

  /**
   * The call itself, sent once and found again by its request id. One signal ends it: the window, the profile, and the
   * call's own total time, which starts now. It also ends the wait for a big-read slot, and the slot is given back.
   */
  private async callOnce(
    node: NodeId,
    computer: ComputerRef,
    method: string,
    row: RoutedRow,
    sent: Record<string, unknown>,
    options: RoutedCallOptions,
    asked: AbortSignal
  ): Promise<RoutedReply> {
    const signal = AbortSignal.any([asked, AbortSignal.timeout(totalMs(method))])
    const release = isRoutedLargeRead(method, sent) ? await remoteCallWaiting('largeRead', () => this.enterLargeRead(node, signal, computer)) : undefined
    try {
      const wire: Wire = { net: routedNetMethod(method), durable: !!row.durable, deadlineMs: deadlineOf(method), enveloped: true, ...(options.noRetry ? { noRetry: true } : {}) }
      return await this.invoke(node, computer, method, wire, sent, { ...options, signal })
    } finally {
      release?.()
    }
  }

  /** Whether a message to the thread, or a person's answer in it, is on its way (`inOrder`). */
  sending(node: NodeId, threadId: string): boolean {
    return this.lastSend.has(`${node}\n${threadId}`)
  }

  /**
   * Runs `work` after the message call before it to the same thread of `node` was answered, for the calls that add a
   * message (`ORDERED_SENDS`); any other call runs at once. A call given up while it waits leaves the line: the one
   * after it still waits for those before.
   */
  private async inOrder<T>(node: NodeId, method: string, params: Record<string, unknown>, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const thread = ORDERED_SENDS.has(method) && typeof params.threadId === 'string' ? params.threadId : undefined
    if (thread === undefined) return work()
    const key = `${node}\n${thread}`
    const before = this.lastSend.get(key) ?? Promise.resolve()
    let done!: () => void
    const mine = new Promise<void>((resolve) => (done = resolve))
    const tail = before.then(() => mine)
    this.lastSend.set(key, tail)
    try {
      await remoteCallWaiting('order', () => new Promise<void>((resolve, reject) => {
        const give = (): void =>
          reject(
            this.deps.signal.aborted
              ? new DomainRpcError('cancelled', 'Mousse is shutting down.')
              : new DomainRpcError('cancelled', 'The request was cancelled.')
          )
        if (signal.aborted) return give()
        signal.addEventListener('abort', give, { once: true })
        void before.then(() => {
          signal.removeEventListener('abort', give)
          resolve()
        })
      }))
      return await work()
    } finally {
      done()
      if (this.lastSend.get(key) === tail) this.lastSend.delete(key)
    }
  }

  /** Both carriers use a send manifest for large agent sends. The transport decides how the bytes travel. */
  private async requireSendUpload(node: NodeId, session: BridgeClient, computer: ComputerRef, method: string, row: RoutedRow): Promise<void> {
    const versions = await this.guard(node, session, computer, () => this.versions(node, session))
    if (
      versions?.['send.open'] === undefined ||
      (!session.putStaged && versions['stage.part'] === undefined) ||
      !routedKeysAt(row, versions[method] ?? 0).includes(ROUTED_STAGED_KEY)
    ) throw computerOutdated(computer, method, ROUTED_STAGED_KEY)
  }

  /**
   * A call and its large values as one send (`sendWithValues`): one send id for every attempt of the same request, so
   * a retry goes on from the bytes the owner holds, or is told the message was accepted and answered with its receipt.
   */
  private async sendWithValues(
    node: NodeId,
    computer: ComputerRef,
    method: string,
    row: RoutedRow,
    params: Record<string, unknown>,
    big: readonly string[],
    options: RoutedCallOptions,
    asked: AbortSignal
  ): Promise<RoutedReply> {
    const rest = { ...params }
    for (const key of big) delete rest[key]
    const send = sendIdOf(method, options.idem)
    const openWire: Wire = { net: routedNetMethod('send.open'), durable: true, deadlineMs: DEFAULT_DEADLINE_MS, enveloped: true }
    const uploaded = remoteCallWait('upload')
    return sendWithValues(
      big.map((key) => valueOfBytes(Buffer.from(JSON.stringify(params[key])))),
      { send, method },
      {
        ...this.sendLane(node, computer, method, params[ROUTED_AGENT_KEY] !== undefined),
        // Each opening is a request of its own: its answer is where the send stands now, never an earlier one's.
        open: (manifest, signal) =>
          this.invoke(node, computer, 'send.open', openWire, manifest, { idem: `${send}:open:${newId('rpc')}`, signal }),
        call: (stages, signal) => {
          uploaded()
          return this.callOnce(node, computer, method, row, { ...rest, [ROUTED_STAGED_KEY]: Object.fromEntries(big.map((key, index) => [key, stages[index]!])) }, options, signal)
        }
      },
      asked
    ).finally(uploaded)
  }

  /** What every send to `node` does the same way, whatever its call: the bulk lane, the wait for a lost link, the stall. */
  private sendLane(node: NodeId, computer: ComputerRef, method: string, allowParts = false): Pick<SendDeps, 'put' | 'reconnected' | 'stallMs' | 'stalled' | 'explain'> {
    return {
      put: (stage, offset, bytes, onHeld, signal) => {
        const session = this.deps.session(node)
        if (session.putStaged) return session.putStaged(stage, offset, bytes, { signal, onHeld })
        // Values read a range at a time go only on the bulk lane.
        if (allowParts && bytes instanceof Uint8Array) return this.putSendParts(node, computer, stage, offset, bytes, onHeld, signal)
        throw computerOutdated(computer, method, ROUTED_STAGED_KEY)
      },
      reconnected: async (signal) => void (await this.reopened(node, computer, Date.now() + RECONNECT_WINDOW_MS, signal, false)),
      stallMs: DEFAULT_DEADLINE_MS + RECONNECT_WINDOW_MS,
      stalled: () => timedOut(computer),
      explain: (error) =>
        error instanceof NetError && error.code === 'deadline_exceeded' ? timedOut(computer) : (translateNetError(error, computer, 'send') ?? error)
    }
  }

  /** Upload a reserved value over a v1 link using the same stage ID on every attempt of the send. */
  private async putSendParts(
    node: NodeId, computer: ComputerRef, stage: string, offset: number, bytes: Uint8Array,
    onHeld: (received: number) => void, signal: AbortSignal
  ): Promise<number> {
    const wire: Wire = { net: routedNetMethod('stage.part'), durable: true, deadlineMs: DEFAULT_DEADLINE_MS, enveloped: true }
    let received = offset
    while (received < offset + bytes.length) {
      const start = received - offset
      const part = bytes.subarray(start, start + ROUTED_STAGE_PART_BYTES)
      const reply = await this.invoke(node, computer, 'stage.part', wire, { stage, offset: received, dataB64: Buffer.from(part).toString('base64') }, { signal })
      if (!reply.ok) {
        const { code, message } = reply.error
        if (code === 'stage_not_found' || code === 'stage_corrupt')
          throw new NetError('conflict', message, { details: { reason: code } })
        throw refusalError(reply.error)
      }
      const progress = reply.result as { stage?: string; received?: number } | undefined
      const next = progress?.received
      if (progress?.stage !== stage || typeof next !== 'number' || !Number.isSafeInteger(next) || next < received + part.length || next > offset + bytes.length)
        throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable reply.')
      received = next
      onHeld(received)
    }
    return received
  }

  /**
   * Whether the bot computer `node` takes a message's files with it (`bots.send.open`, the bulk lane, then
   * `bots.chat.send` naming them, version 2): the session has the bulk lane and the computer offers both. Otherwise its
   * files go ahead of the message (`bots.stage`).
   */
  async takesBotSends(node: NodeId): Promise<boolean> {
    const session = await timeRemoteCall({ to: node, method: 'net.info' }, () => this.sessionFor(node, this.deps.computer(node)))
    if (typeof session.putStaged !== 'function') return false
    const versions = await this.botVersions(node, session)
    return versions?.['bots.send.open'] !== undefined && (versions['bots.chat.send'] ?? 1) >= 2
  }

  /**
   * A message to a bot of `node` and its files as one send (`sendWithValues`): `bots.send.open`, each file's bytes on the
   * bulk lane, then `bots.chat.send` naming them (`sent`), which answers the message. One send id for every attempt of
   * the same message (its `clientRequestId`), so a retry goes on from the bytes the bot's computer holds, or is told the
   * message was accepted and answered with it from that computer's request ledger. Answers the call's result.
   */
  async sendToBot(
    node: NodeId,
    message: { botId: string; params: Record<string, unknown> & { clientRequestId: string }; files: ReadonlyArray<{ name: string; value: SendValue }> },
    signal?: AbortSignal
  ): Promise<unknown> {
    const computer = this.deps.computer(node)
    const asked = AbortSignal.any([this.deps.signal, ...(signal ? [signal] : [])])
    const request = message.params.clientRequestId
    const send = sendIdOf('bots.chat.send', request)
    const reply = await timeRemoteCall({ to: node, method: 'bots.chat.send', botId: message.botId, write: true }, () => {
      const uploaded = remoteCallWait('upload')
      return sendWithValues(
        message.files.map((file) => file.value),
        { send, method: 'bots.chat.send' },
        {
          ...this.sendLane(node, computer, 'bots.chat.send'),
          // Each opening is a request of its own: its answer is where the send stands now, never an earlier one's.
          open: async (manifest, signal) => ({
            ok: true,
            result: await this.runBot(node, 'bots.send.open', { botId: message.botId, send, items: manifest.items }, { write: true, idem: `${send}:open:${newId('rpc')}`, signal })
          }),
          call: async (stages, signal) => {
            uploaded()
            return {
              ok: true,
              result: await this.runBot(
                node,
                'bots.chat.send',
                { ...message.params, sent: message.files.map((file, index) => ({ stage: stages[index]!, name: file.name })) },
                { write: true, idem: request, signal }
              )
            }
          }
        },
        asked,
        // As large as a file attached there; the router sends a file over 25 MiB only to a computer that takes it.
        { item: REMOTE_BOT_LARGE_FILE_BYTES }
      ).finally(uploaded)
    })
    return reply.ok ? reply.result : undefined
  }

  /**
   * Runs one of the bot methods `node` offers other devices (`remoteBotMethods` there, named as they are) and returns
   * its result, or throws what the person should see. A lost reply is found again as a routed write's is: the same
   * request id, and the same idempotency key, so the bot's computer answers its saved result and never runs it twice.
   * It takes none of the slots of large routed reads and asks no row versions: a bot call never waits behind a thread's.
   */
  async callBot(node: NodeId, method: string, params: Record<string, unknown>, options: BotCallOptions): Promise<unknown> {
    const long = (options.deadlineMs ?? 0) > DEFAULT_DEADLINE_MS
    return timeRemoteCall({ to: node, method, botId: params.botId, write: options.write, long }, () => this.runBot(node, method, params, options))
  }

  private async runBot(node: NodeId, method: string, params: Record<string, unknown>, options: BotCallOptions): Promise<unknown> {
    const computer = this.deps.computer(node)
    // A request over one message would be refused there anyway; the bot's own rows keep every value well below it.
    if (sizeOf(params) > ROUTED_INLINE_MAX_BYTES)
      throw new DomainRpcError('too_large', `This is too large to send to a bot on ${computer.name}.`, { node, name: computer.name, method })
    const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS
    const noRetry = options.noRetry === true
    const signal = AbortSignal.any([
      this.deps.signal,
      ...(options.signal ? [options.signal] : []),
      AbortSignal.timeout(noRetry ? deadlineMs : deadlineMs + RECONNECT_WINDOW_MS)
    ])
    const wire: Wire = {
      net: method,
      durable: !noRetry && options.write,
      deadlineMs,
      enveloped: false,
      ...(noRetry ? { noRetry: true } : {})
    }
    const reply = await this.invoke(node, computer, method, wire, params, { ...options, signal })
    return reply.ok ? reply.result : undefined
  }

  /** What this computer follows on others live, by the computer. */
  private readonly readers = new Map<NodeId, Set<LiveReader>>()

  /**
   * Follows `subject` on `node` live until the reader is closed (`docs/plans/live-views.md`): it opens through the same
   * gate as a call, opens again whenever it may, and its `state` says whether what it gave is what that computer shows.
   */
  follow(node: NodeId, subject: LiveSubject, on: Pick<LiveReaderOptions, 'apply' | 'notice' | 'changed'>): LiveReader {
    const computer = this.deps.computer(node)
    const held = this.readers.get(node) ?? new Set()
    this.readers.set(node, held)
    const reader: LiveReader = new LiveReader({
      ...on,
      online: () => this.deps.status?.(node)?.kind !== 'offline',
      open: async (handlers) => {
        const session = await this.sessionFor(node, computer)
        if (!session.view) throw computerOutdated(computer, 'live views')
        return session.view(subject, handlers)
      },
      closed: () => {
        held.delete(reader)
        if (!held.size && this.readers.get(node) === held) this.readers.delete(node)
      }
    })
    held.add(reader)
    reader.start()
    return reader
  }

  /**
   * `node`'s status changed, or what this computer may do there: what waits for it or was refused goes on at once, and
   * what it shows is offline while it is.
   */
  statusChanged(node: NodeId): void {
    for (const reader of [...(this.readers.get(node) ?? [])]) reader.statusChanged()
  }

  /**
   * The session with `node`, gated on its status, for every call, bot call, version read and live view. Online, the
   * session is used. Connecting, the call waits for the status to change, at most `connectWaitMs`, and is "connecting" if
   * it still is then. Offline, cut off for its version, or no longer letting this computer in, it fails at once with that
   * kind and nothing is sent (`statusRefusal`). A computer without a status (a v1 device) is asked for its session.
   */
  private async sessionFor(node: NodeId, computer: ComputerRef, signal?: AbortSignal): Promise<BridgeClient> {
    const giveUpAt = Date.now() + engineLimits().connectWaitMs
    const wait = signal ? AbortSignal.any([this.deps.signal, signal]) : this.deps.signal
    for (;;) {
      const status = this.deps.status?.(node)
      const refused = status && statusRefusal(status, computer)
      if (refused) throw refused
      if (status?.kind !== 'connecting') {
        try {
          return this.deps.session(node)
        } catch (error) {
          // A link that went a moment before the status says so: the call waits only once the status is connecting.
          if (!isLinkLoss(error) || this.deps.status?.(node)?.kind !== 'connecting')
            throw translateNetError(error, computer, 'session') ?? error
        }
      }
      if (wait.aborted) throw new DomainRpcError('cancelled', 'The request was cancelled.')
      if (Date.now() >= giveUpAt) throw computerConnecting(computer)
      await remoteCallWaiting('connect', () => this.nextChange(node, giveUpAt, wait))
    }
  }

  /** Settles at `node`'s next change (`changed`), at `until` at the latest, or when `signal` aborts. */
  private async nextChange(node: NodeId, until: number, signal: AbortSignal): Promise<void> {
    const left = until - Date.now()
    if (left <= 0 || signal.aborted) return
    const settled = new AbortController()
    const either = AbortSignal.any([signal, settled.signal])
    try {
      await Promise.race([
        this.deps.changed(node, either).catch(() => undefined),
        this.sleep(left, either).catch(() => undefined)
      ])
    } finally {
      settled.abort()
    }
  }

  /** The error of a call whose computer went away and that changed nothing there. */
  private away(node: NodeId, computer: ComputerRef): DomainRpcError {
    const gone = this.deps.gone?.(node)
    return gone ? pairingGone(computer, gone, false) : computerOffline(computer)
  }

  /** Runs `work` and turns what it throws into the error a person sees. */
  private async guard<T>(
    node: NodeId,
    session: BridgeClient,
    computer: ComputerRef,
    work: () => Promise<T>
  ): Promise<T> {
    try {
      return await work()
    } catch (error) {
      if (this.deps.signal.aborted) throw new DomainRpcError('cancelled', 'Mousse is shutting down.')
      if (isUnresponsive(error)) throw stoppedAnswering(computer)
      if (isLinkLoss(error) || session.state() !== 'open') throw this.away(node, computer)
      throw translateNetError(error, computer, 'call') ?? error
    }
  }

  /**
   * At most `ROUTED_LARGE_READS_PER_CALLER` big reads at once per computer: the owner refuses one more, so it waits here.
   */
  private async enterLargeRead(
    node: NodeId,
    signal: AbortSignal,
    computer: ComputerRef
  ): Promise<() => void> {
    let entry = this.large.get(node)
    if (!entry) this.large.set(node, (entry = { running: 0, waiting: [] }))
    const slots = entry
    while (slots.running >= ROUTED_LARGE_READS_PER_CALLER) {
      // A call that is cancelled or runs out of time stops waiting, so it never takes a slot it cannot use.
      await new Promise<void>((resolve, reject) => {
        const wake = (): void => {
          signal.removeEventListener('abort', give)
          resolve()
        }
        const give = (): void => {
          const at = slots.waiting.indexOf(wake)
          if (at >= 0) slots.waiting.splice(at, 1)
          reject(
            this.deps.signal.aborted
              ? new DomainRpcError('cancelled', 'Mousse is shutting down.')
              : new DomainRpcError('rate_limited', `${computer.name} is busy with other reads. Try again in a moment.`, {
                  node: computer.node,
                  name: computer.name,
                  limit: 'routedLargeReadsPerCaller',
                  value: ROUTED_LARGE_READS_PER_CALLER,
                  side: 'this_computer'
                })
          )
        }
        if (signal.aborted) return give()
        signal.addEventListener('abort', give, { once: true })
        slots.waiting.push(wake)
      })
    }
    slots.running += 1
    let released = false
    return () => {
      if (released) return
      released = true
      slots.running -= 1
      slots.waiting.shift()?.()
      if (!slots.running && !slots.waiting.length) this.large.delete(node)
    }
  }

  /** Moves large values into resumable uploads that the routed call names by id. */
  private async stageLarge(
    node: NodeId,
    session: BridgeClient,
    computer: ComputerRef,
    method: string,
    row: RoutedRow,
    params: Record<string, unknown>,
    big: readonly string[],
    signal: AbortSignal
  ): Promise<Record<string, unknown>> {
    const versions = await this.guard(node, session, computer, () => this.versions(node, session))
    if (versions?.['stage.open'] === undefined || versions['stage.part'] === undefined || !routedKeysAt(row, versions[method] ?? 0).includes(ROUTED_STAGED_KEY))
      throw computerOutdated(computer, method, ROUTED_STAGED_KEY)
    const out = { ...params }
    const staged: Record<string, string> = {}
    for (const key of big) {
      staged[key] = await this.stageInParts(node, computer, params[key], signal)
      delete out[key]
    }
    out[ROUTED_STAGED_KEY] = staged
    return out
  }

  /**
   * One value, a part at a time (`routed.stage.open`, `routed.stage.part`), each part sent the way every routed write
   * is (`invoke`); answers the id the owner holds it under. The upload ends when it stops moving for as long as one call
   * may take, not at a fixed total time (`uploadInParts`).
   */
  private async stageInParts(node: NodeId, computer: ComputerRef, value: unknown, signal: AbortSignal): Promise<string> {
    const wire = (method: string): Wire => ({ net: routedNetMethod(method), durable: true, deadlineMs: DEFAULT_DEADLINE_MS, enveloped: true })
    try {
      return await uploadInParts(
        (method, params, options) => this.invoke(node, computer, method, wire(method), params, options),
        value,
        { signal, stallMs: DEFAULT_DEADLINE_MS + RECONNECT_WINDOW_MS, stalled: () => timedOut(computer) }
      )
    } catch (error) {
      // A part is not something a person did: one that went unconfirmed means the computer went or did not answer.
      if (error instanceof DomainRpcError && error.code === 'outcome_uncertain' && !this.deps.signal.aborted)
        throw this.deps.gone?.(node) || (error.details as { offline?: unknown } | undefined)?.offline
          ? this.away(node, computer)
          : signal.aborted
            ? new DomainRpcError('cancelled', 'The request was cancelled.')
            : timedOut(computer)
      throw error
    }
  }

  /**
   * Sends the call and finds its reply. A write is sent once: if the link is lost before the reply
   * arrives, the call waits for the link, asks for the result of the same request id, and only if the
   * owner never saw it sends it again with the same id and idempotency key, which the owner answers
   * with the first result if it did.
   */
  private async invoke(
    node: NodeId,
    computer: ComputerRef,
    method: string,
    wire: Wire,
    params: Record<string, unknown>,
    options: RoutedCallOptions & { signal: AbortSignal }
  ): Promise<RoutedReply> {
    let id = newId('rpc') as RpcId
    const idem = wire.durable ? `${method}:${options.idem ?? id}`.slice(0, 256) : undefined
    // When the first busy refusal of this read came, and how many followed (`busyRetryMs`).
    let busySince: number | undefined
    let busyTries = 0
    const deadlineMs = wire.deadlineMs
    // A result asked for again waits at most what is left of the call's own time, and no less than the result-wait
    // floor (v1 owners answer at once anyway): an engine owner holds the answer while the handler still runs.
    const deadlineAt = Date.now() + deadlineMs
    const remaining = (): number => Math.max(engineLimits().resultWaitFloorMs, deadlineAt - Date.now())
    const signal = options.signal
    let session = await this.sessionFor(node, computer, signal)
    params = await this.withStarters(node, session, computer, method, params)
    let afterLoss = false
    for (;;) {
      try {
        let reply: unknown
        if (afterLoss && wire.durable) {
          // The owner may have run it already: its result is asked for before the request is repeated.
          try {
            reply = await session.rpcResult(id, { deadlineMs: remaining(), signal, method: wire.net })
          } catch (error) {
            if (!(error instanceof NetError && error.code === 'outcome_uncertain')) throw error
            reply = await this.send(session, wire.net, params, id, idem, deadlineMs, signal, options)
          }
        } else reply = await this.send(session, wire.net, params, id, idem, deadlineMs, signal, options)
        return await this.settle(node, session, computer, method, wire, id, reply, signal)
      } catch (error) {
        if (this.deps.signal.aborted) throw new DomainRpcError('cancelled', 'Mousse is shutting down.')
        if (signal.aborted) {
          // The window gave up, or the call ran out of its total time. A write may have gone through.
          if (wire.durable) throw mayHaveHappened(computer, method)
          throw (signal.reason as { name?: string } | undefined)?.name === 'TimeoutError'
            ? timedOut(computer)
            : new DomainRpcError('cancelled', 'The request was cancelled.')
        }
        // A computer that is connected and did not answer in time is slow, not gone. A read that is still
        // running there is never sent again; a write is asked for its result once, then left as unknown.
        if (error instanceof NetError && error.code === 'deadline_exceeded' && session.state() === 'open') {
          if (!wire.durable) throw timedOut(computer)
          try {
            const late = await session.rpcResult(id, { deadlineMs: remaining(), signal, method: wire.net })
            return await this.settle(node, session, computer, method, wire, id, late, signal)
          } catch (lateError) {
            if (
              method === 'bots.fileAccess.set' &&
              lateError instanceof NetError &&
              lateError.code === 'conflict' &&
              isBotFileAccessRefusalReason((lateError.details as { reason?: unknown } | undefined)?.reason)
            )
              throw translateNetError(lateError, computer, method, { reasons: true }) ?? lateError
            // A bot create the computer refused for its model before it made anything, kept with the request there.
            if (
              method === 'bots.create' &&
              lateError instanceof NetError &&
              lateError.code === 'conflict' &&
              (lateError.details as { reason?: unknown } | undefined)?.reason === 'model_unavailable'
            )
              throw translateNetError(lateError, computer, method, { reasons: true }) ?? lateError
            throw mayHaveHappened(computer, method)
          }
        }
        // The computer stopped answering with the call in flight, and the link was closed for it: a read has no
        // answer, a write may or may not have happened. Neither waits for the link to come back; the next call does.
        if (isUnresponsive(error)) throw wire.durable ? mayHaveHappened(computer, method) : stoppedAnswering(computer)
        const lost = isLinkLoss(error) || session.state() !== 'open'
        if (!lost) {
          // A read refused as busy before it ran (no stream place, or the other computer's own limit) is asked again
          // quietly, with a growing wait, until `busyRetryMs` after its first refusal and within its own deadline; only
          // then is the person told the computer is busy. The exchange already tried again for a stream that found no
          // place, and its error says how long (`waitedMs`), so that time counts. A durable write is not sent again
          // here: it is found by its request id. Numbered inputs may be; the owner drops a repeat.
          if (!wire.durable && !wire.noRetry && error instanceof NetError && error.code === 'rate_limited') {
            const waited = (error.details as { waitedMs?: unknown } | undefined)?.waitedMs
            busySince ??= Date.now() - (typeof waited === 'number' && waited > 0 ? waited : 0)
            const left = Math.min(busySince + engineLimits().busyRetryMs, deadlineAt) - Date.now()
            if (left > 0) {
              await remoteCallWaiting('busy', () => this.sleep(Math.min(BUSY_RETRY_FIRST_MS * 2 ** Math.min(busyTries++, 4), left), signal))
              // A new request id: the refusal may be kept as the first one's answer there.
              id = newId('rpc') as RpcId
              continue
            }
          }
          if (error instanceof NetError && error.code === 'outcome_uncertain')
            throw mayHaveHappened(computer, method)
          throw translateNetError(error, computer, method, { reasons: !wire.enveloped }) ?? error
        }
        // The link went away with the call in flight. Ephemeral calls never retry; a read retries once; a write is
        // found again by its request id.
        if (wire.noRetry || (afterLoss && !wire.durable)) throw this.away(node, computer)
        session = await this.reopened(node, computer, Date.now() + RECONNECT_WINDOW_MS, signal, wire.durable)
        afterLoss = true
      }
    }
  }

  private send(
    session: BridgeClient,
    net: string,
    params: Record<string, unknown>,
    id: RpcId,
    idem: string | undefined,
    deadlineMs: number,
    signal: AbortSignal,
    options: RoutedCallOptions
  ): Promise<unknown> {
    return session.rpc(net, params, {
      id,
      ...(idem ? { idem } : {}),
      deadlineMs,
      signal,
      ...(options.onProgress ? { onProgress: options.onProgress } : {})
    })
  }

  private async reopened(
    node: NodeId,
    computer: ComputerRef,
    giveUpAt: number,
    signal: AbortSignal,
    durable: boolean
  ): Promise<BridgeClient> {
    for (;;) {
      if (signal.aborted) throw new DomainRpcError('cancelled', 'The request was cancelled.')
      try {
        return this.deps.session(node)
      } catch {
        const gone = this.deps.gone?.(node)
        if (gone) throw pairingGone(computer, gone, durable)
        if (Date.now() >= giveUpAt)
          // A write may have reached the computer before the link went: say so instead of "offline".
          throw durable
            ? new DomainRpcError(
                'outcome_uncertain',
                `${computer.name} went offline before it confirmed this. It may have happened; check when it is back.`,
                { node: computer.node, name: computer.name, offline: true }
              )
            : computerOffline(computer)
        await remoteCallWaiting('reconnect', () => this.nextChange(node, giveUpAt, signal))
      }
    }
  }

  /**
   * A reply, a durable result sent as an artifact, or a paged reply followed to its end. A call that is not a routed
   * row (a bot's, `callBot`) answers its result as it is, and refuses with a Net error, not a routed envelope.
   */
  private async settle(
    node: NodeId,
    session: BridgeClient,
    computer: ComputerRef,
    method: string,
    wire: Wire,
    id: RpcId,
    reply: unknown,
    signal: AbortSignal
  ): Promise<RoutedReply> {
    if ((reply as { kind?: unknown } | null)?.kind === 'bridge.artifact.result.v1') {
      if (!this.deps.resolveArtifact)
        throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable reply.')
      reply = await this.deps.resolveArtifact(node, session, reply, id, wire.net, signal)
    }
    if (!wire.enveloped) return { ok: true, result: reply }
    // A paged reply is also `{ ok: true }`, so it is told apart first.
    if (!isRoutedPagedReply(reply)) {
      if (isRoutedReply(reply)) return reply
      throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable reply.')
    }
    const fetchPage = async (id: string, index: number): Promise<RoutedPage> => {
      const page = (await session.rpc(
        routedNetMethod('page'),
        { id, index },
        { id: newId('rpc'), deadlineMs: 20_000, signal }
      )) as RoutedReply
      if (!isRoutedReply(page)) throw new DomainRpcError('bad_reply', 'A page was unreadable.')
      if (!page.ok) throw refusalError(page.error)
      return page.result as RoutedPage
    }
    // One stream on the bulk lane for the whole reply, where the owner serves that: not a call per page.
    const readWhole =
      session.getHeldReply && (await this.info(node, session).catch(() => undefined))?.replyBlob
        ? (paged: RoutedPaged) => session.getHeldReply!(paged.id, paged.bytes, { signal })
        : undefined
    try {
      return await readPagedReply(reply.paged, fetchPage, readWhole)
    } catch (error) {
      // It gave way to newer answers before it was read: the read is asked again, as one refused as busy is (`invoke`).
      if (error instanceof DomainRpcError && error.code === 'page_expired')
        throw busyError({ limit: 'routedPagesCallerBytes', side: 'other_computer' })
      throw error
    }
  }
}

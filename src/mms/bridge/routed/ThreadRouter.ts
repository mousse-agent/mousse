import type { ComputerStatusKind } from '../../../shared/netEngine/computerStatus'
import {
  ROUTED_JOB_METHODS,
  ROUTED_METHODS,
  ROUTED_AGENT_KEY,
  ROUTED_AGENT_BOT_KEY,
  ROUTED_AGENT_CHAIN_KEY,
  ROUTED_AGENT_JOIN_KEY,
  ROUTED_SEND_WINDOW_KEY,
  routedKeyForbidden,
  type RoutedRow
} from '../../../shared/bridge/routed'
import { FIRST_SEND_BINDING_CAPABILITY } from '../../protocol/types'
import { botTerminalOwner } from '../../../shared/bots/personal/terminal'
import {
  outgoingMessageText,
  qualifyRoutedResult,
  unqualifyRoutedParams,
  type QualifyContext
} from '../../../shared/bridge/routedIds'
import type { NodeDelegation, NodeId, Roster } from '../../../shared/net'
import { isId } from '../../../shared/net'
import { routedFilesSupport, type RoutedFilesSupport } from '../../../shared/bridge/threadFiles'
import { withoutQuoteSourcesNote } from '../../../shared/quoteSources'
import { REPLY_IMAGE_MARKUP_SINCE } from '../../../shared/replyImages'
import { parseQualifiedId, qualifyId } from '../../../shared/threadRef'
import type { MmsProfileServices } from '../../MmsProfileServices'
import type { NetService } from '../../net/NetService'
import { outgoingThreadId, placeOfComputer, threadRefPlacesOf } from '../../refs/threadRefs'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { HandlerContext } from '../../protocol/handlers'
import type { ThreadRouterPort } from '../../protocol/threadRouterPort'
import { listedProjectsFor, listedThreadsFor } from '../../protocol/threadVisibility'
import type { BridgeHub } from '../hub'
import { isListedComputer } from './listRows'
import type { MergedLists } from './mergedLists'
import {
  computerNeedsUpdate,
  computerOffline,
  computerOutdated,
  mixedComputers,
  notAvailableRemotely,
  onlyThisComputer,
  routesForPerson,
  translateNetError,
  unknownComputer,
  type ComputerRef
} from './computerErrors'
import { RoutedClient, type RoutedClientDeps } from './RoutedClient'
import { AttachedThreads, type AttachedThreadsOptions } from './attachedThreads'
import { AttachedTerminals } from './attachedTerminals'
import { RemoteBrowsers } from './remoteBrowsers'
import { RemoteGoogleSignIns, SIGN_IN_ANSWERS, SIGN_IN_CANCELS, SIGN_IN_FINISHES, SIGN_IN_STARTS } from './remoteGoogleSignIns'
import type { RemoteBotBrowserControl, RemoteBotBrowserControlAction, RemoteBotBrowserViewResult } from '../../../shared/bots/personal/remoteBrowser'
import type { PeerDirectory } from '../peers'

/** Methods whose result on this computer carries the complete list of threads or projects. */
const RESULT_WITH_THREADS = new Set([
  'threads.create',
  'threads.delete',
  'threads.rename',
  'threads.pin',
  'threads.archive',
  'threads.regenerateTitle',
  'threads.setModel',
  'threads.setWorktreeEnabled',
  'pullRequests.link',
  'pullRequests.startThread',
  'pullRequests.unlink',
  'pullRequests.watch'
])
const RESULT_WITH_PROJECTS = new Set(['projects.open', 'projects.remove', 'projects.rename', 'projects.pin', 'projects.setIcon', 'projects.setSettings', 'projects.setPath', 'sourceControl.clone'])
/** Git actions that report progress: it comes back on the call itself, to the window that started the action. */
const GIT_PROGRESS = new Set([
  'git.checkout',
  'git.commit',
  'git.push',
  'git.fetch',
  'git.pull',
  'git.createBranch',
  'git.renameBranch',
  'git.deleteBranch',
  'sourceControl.clone'
])
/** Methods a person uses to send a message: the thread they are sent in moves to the front. */
const SENDS = new Set(['orchestrator.send', 'queue.enqueue'])
/** Methods whose request id the caller supplies, so a retry of the same request reaches the same execution. */
const REQUEST_ID_IS_IDEM = new Set(['orchestrator.send', 'queue.enqueue'])
/**
 * Calls whose `clientRequestId` only names the attempt on this computer: it is the call's idempotency key (`idemOf`),
 * so a person's answer sent again after a lost link or a busy refusal is answered from the owner's request ledger and
 * never settles twice. The owner's row has no such key, so it is not sent as a param.
 */
const CLIENT_REQUEST_ID_IS_IDEM_ONLY = new Set(['orchestrator.answerQuestions', 'orchestrator.dismissQuestions'])
/**
 * The calls that send a person's chat text to a thread there, and the param that holds it. Its references and thread
 * links are named the way the owner names threads (`outgoingMessageText`). Any other text is sent as written: a saved
 * file's content, a commit message, a task's note.
 */
const MESSAGE_TEXT_PARAMS: Readonly<Record<string, string>> = {
  'orchestrator.send': 'content',
  'orchestrator.steer': 'text',
  'queue.enqueue': 'content',
  'queue.edit': 'content',
  'pullRequests.startThread': 'message'
}

/** A secret card's answers (`secrets.requests.*`): a person at a window only, as on the computer that runs the thread. */
const SECRET_CARD_ANSWERS: ReadonlySet<string> = new Set(['secrets.requests.answer', 'secrets.requests.useSaved', 'secrets.requests.decline'])

/** Keys a window sends that name this computer's own binding; the owner supplies its own. */
const LOCAL_BINDING_KEYS = ['profileId', 'expectedProfileId']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

export interface ThreadRouterOptions {
  services: MmsProfileServices
  net: Pick<NetService, 'runtime'>
  /** The other computers and a client for each, over v1 or an engine pairing. */
  peers: Pick<PeerDirectory, 'client' | 'computers' | 'online' | 'name' | 'nextChange'> & Partial<Pick<PeerDirectory, 'cutOff' | 'status' | 'gone' | 'onStatus' | 'onFull' | 'accountDevices' | 'isEngine' | 'openBrowserView'>>
  /** Whether threads route to other computers (`bridgeOn`). */
  enabled(): boolean
  hub: BridgeHub
  /** Copies of the threads read here, for when their computer is offline. */
  copies: AttachedThreadsOptions['copies']
  /** Ends every wait when the profile closes. */
  signal: AbortSignal
  /** Reads a durable result sent as an artifact (`RoutedClientDeps.resolveArtifact`). */
  resolveArtifact?: RoutedClientDeps['resolveArtifact']
  /** Tests inject a client with other timings. */
  client?: RoutedClient
  /** How long a thread nobody has in view stays attached (default 10 minutes). */
  idleMs?: number
  /** Threads attached at once per computer (default 16) and in all (default 32). */
  maxPerComputer?: number
  maxTotal?: number
}

/**
 * Sends a call that names a thread or project of another of the user's computers to the computer that
 * runs it, and brings back what it answers as if this computer had run it.
 *
 * It serves a person on this computer: a window (`gui`) or the command line (`cli`, `routesForPerson`). The agents of
 * this computer never route through it, so an agent cannot act on another computer's threads as the person. A call names its
 * computer by qualified ids (`<node>:<thread>`); a call that names two computers, or one and this
 * one, is refused. The call is a row of the routed table, so it reaches only what the owner offers.
 */
export class ThreadRouter implements ThreadRouterPort {
  readonly client: RoutedClient
  readonly attached: AttachedThreads
  /** The terminals this computer opened on other computers: their output and their numbered input. */
  readonly terminals: AttachedTerminals
  /** Git actions in progress on another computer, by operation, with the connection of the window that started each. */
  private readonly git = new Map<string, string>()

  constructor(private readonly options: ThreadRouterOptions) {
    const { services, net } = options
    this.client =
      options.client ??
      new RoutedClient({
        session: (node) => options.peers.client(node),
        status: (node) => options.peers.status?.(node),
        gone: (node) => options.peers.gone?.(node),
        changed: (node, signal) => options.peers.nextChange(node, signal),
        computer: (node) => this.computer(node),
        signal: options.signal,
        resolveArtifact: options.resolveArtifact
      })
    this.attached = new AttachedThreads({
      services,
      client: this.client,
      copies: options.copies,
      self: () => net.runtime().identity.self()?.node,
      idleMs: options.idleMs,
      maxPerComputer: options.maxPerComputer,
      maxTotal: options.maxTotal,
      listed: (qualified) => this.lists?.row(qualified) as Record<string, unknown> | undefined,
      computer: (node) => this.computer(node)
    })
    this.terminals = new AttachedTerminals({ services, client: this.client })
    const peers = options.peers
    // The browsers of those threads, watched and used from a window here on the threads' own wire.
    this.browsers = peers.openBrowserView
      ? new RemoteBrowsers({
          whose: 'thread',
          computer: (node) => this.computer(node),
          open: (node) => peers.openBrowserView!(node, 'thread'),
          // Sent at most once: a lost reply is never followed by the same input again.
          call: (node, method, params, signal) => this.client.call(node, method, params, { noRetry: true, ...(signal ? { signal } : {}) })
        })
      : undefined
    this.offStatus = peers.onStatus?.((node) => this.client.statusChanged(node))
    this.offFull = peers.onFull?.((node) => this.attached.givePlace(node))
    // A window that goes away takes its leases with it.
    this.offClosed = services.domains?.onConnectionClosed((id) => this.connectionClosed(id))
  }
  private offClosed?: () => void
  private readonly offStatus?: () => void
  private readonly offFull?: () => void
  private readonly browsers?: RemoteBrowsers
  private readonly signIns = new RemoteGoogleSignIns()
  /** Window bindings whose end is already watched. */
  private readonly watched = new WeakSet<AbortSignal>()

  /** Whether routing is on for this profile: v1 Bridge with the routing flag, or the engine. */
  enabled(): boolean {
    return this.options.enabled()
  }

  computer(node: NodeId): ComputerRef {
    return { node, name: this.nameOf(node) }
  }

  /** The merged lists of the other computers, told what a person does here (opens, sends). */
  setLists(lists: Pick<MergedLists, 'noteOpened' | 'noteSent' | 'row'> | undefined): void {
    this.lists = lists
  }
  private lists?: Pick<MergedLists, 'noteOpened' | 'noteSent' | 'row'>

  /**
   * The other computers of the user whose threads are listed (see `PeerDirectory.computers`). `undefined` when
   * v1 is the only source and its roster cannot be read.
   */
  pairedComputers(options: { notUsed?: boolean } = {}): ComputerRef[] | undefined {
    return this.options.peers.computers(options)
  }

  /** Whether calls to `node` can go now (its status, for a computer of the new networking). */
  isOnline(node: NodeId): boolean {
    return this.options.peers.online(node)
  }

  /** Its one status kind; a computer of the older networking, which has none, is online or offline. */
  statusOf(node: NodeId): ComputerStatusKind {
    return this.options.peers.status?.(node)?.kind ?? (this.options.peers.online(node) ? 'online' : 'offline')
  }

  /** Which computer needs a Mousse update while `node` is cut off for its version: nothing of it is used then. */
  cutOff(node: NodeId): 'there' | 'here' | undefined {
    return this.options.peers.cutOff?.(node)
  }

  /**
   * `node` is none of the owner's other devices this computer knows (roster or pairing); false while that is not known.
   * A pairing in any state counts as known (one whose key was replaced is not serving, but it is not a stranger).
   */
  private unknown(node: NodeId): boolean {
    const known = this.options.peers.accountDevices?.()
    return !!known && !known.includes(node) && !this.options.peers.isEngine?.(node)
  }

  private nameOf(node: NodeId): string {
    return this.options.peers.name(node, 'the other computer')
  }

  private selfNode(): string | undefined {
    try {
      return this.options.net.runtime().identity.self()?.node
    } catch {
      return undefined
    }
  }

  /** `node` and this computer, and how text sent there names a thread of this one so that it opens there. */
  outgoing(node: string): QualifyContext {
    const { services } = this.options
    const places = threadRefPlacesOf(services, (id) => !services.threads.getThread(id))
    return { node, self: this.selfNode(), threadHere: (threadId) => outgoingThreadId(places, node, threadId) }
  }

  async dispatch(
    ctx: HandlerContext,
    method: string,
    params: unknown
  ): Promise<{ result: unknown } | undefined> {
    // `threads.focus` is the router's own method: the handler calls `focus` below. Reordering is an overlay
    // this computer keeps for itself: the handler places the rows of other computers among its own.
    // `bots.focus`, `bots.transfer`, `bots.remote.file`, `bots.remote.fileInfo`, `bots.remote.files` and the applet calls are the bot router's (`BotRouter.focus`, `BotRouter.transfer`,
    // `BotRouter.file`, `BotRouter.folder`, `BotRouter.applet`, `BotRouter.appletSave`); an applet's state is its own words, never ids to route. So are an
    // offered message's Send and state (`BotRouter.offerSend`, `offerState`), which this computer answers alone.
    // `settings.set` saves this computer's settings: an id in one (the pill's bot of another computer) is only a value.
    if (method === 'settings.set' || method === 'threads.focus' || method === 'threads.remote.browserView' || method === 'threads.remote.browserControl' || method === 'bots.focus' || method === 'bots.transfer' || method === 'bots.remote.file' || method === 'bots.remote.fileInfo' || method === 'bots.remote.files' || method === 'bots.remote.browserView' || method === 'bots.remote.browserControl' || method === 'bots.remote.webPicture' || method === 'bots.remote.applet' || method === 'bots.remote.appletState' || method === 'bots.remote.offerSend' || method === 'bots.remote.offerState' || method === 'bots.remote.grantOpen' || method === 'bots.remote.grantEnd' || method === 'bots.remote.grantState' || !isRecord(params)) return undefined
    // A CLI that names a qualified id is still refused below; a window's drag is the handler's to place.
    if ((method === 'threads.reorder' || method === 'projects.reorder') && ctx.connection?.clientType === 'gui')
      return undefined
    // The wait for the browser is this computer's; what it brings goes on as the answer.
    const row = ROUTED_METHODS[method === SIGN_IN_FINISHES ? SIGN_IN_ANSWERS : method]
    const split = unqualifyRoutedParams(params)
    const target = this.targetNode(row, params)
    // An automation of another computer is named `<node>:<jobId>`, like its threads; a plain id is one of this computer's.
    const job = ROUTED_JOB_METHODS.includes(method) && typeof params.id === 'string' ? parseQualifiedId(params.id) : undefined
    if (job) split.params.id = job.id
    else if (ROUTED_JOB_METHODS.includes(method) && typeof params.id === 'string') split.hasLocal = true
    const nodes = [...new Set([...split.nodes, ...(target ? [target] : []), ...(job ? [job.node] : [])])]
    if (!nodes.length) return undefined
    // Networking or thread routing is off: refuse qualified remote ids cleanly instead of letting them fall into local stores.
    if (!this.enabled()) throw computerOffline(this.computer(nodes[0] as NodeId))
    // A person on this computer routes, from a window or the command line; a routed call never goes on to a third.
    if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
    if (nodes.length > 1 || split.hasLocal) throw mixedComputers()
    const node = nodes[0] as NodeId
    if (node === this.selfNode())
      throw new DomainRpcError('invalid_params', 'That thread is on this computer. Use its own id.')
    if (this.unknown(node)) throw unknownComputer(node)
    const computer = this.computer(node)
    // Cut off for its version: no call, read or copy of its threads until a connection agrees a version.
    const cutOff = this.cutOff(node)
    if (cutOff) throw computerNeedsUpdate(computer, cutOff)
    // A window let go of a terminal it found there (its tab closed): this computer stops reading it. The terminal is not
    // that window's to stop, so only its view is closed; the terminal keeps running there.
    if (method === 'pty.detach') {
      const ptyId = split.params.ptyId
      if (typeof ptyId !== 'string' || !ptyId || ptyId.length > 256) throw new DomainRpcError('invalid_params', 'ptyId is required.')
      this.terminals.detach(node, ptyId)
      return { result: { ok: true } }
    }
    if (!row) throw notAvailableRemotely(computer, method)
    const context: QualifyContext = { ...this.outgoing(node), placeOf: (id) => placeOfComputer(this.options.services, id) }
    const owner = this.ownerParams(method, row, split.params, context)
    const field = MESSAGE_TEXT_PARAMS[method]
    const words = field && owner[field]
    if (field && typeof words === 'string') {
      const visible = withoutQuoteSourcesNote(words)
      if (visible !== words) {
        const versions = await this.client.versionsOrRefusal(node, ctx.connection.lifetime)
        if ((versions?.['queue.edit'] ?? 0) < 3) owner[field] = visible
      }
    }
    // The command line routes as it works here: a first message sent unbound, and no answer to a held chain. Only a
    // window's call carries what a window adds.
    const fromWindow = ctx.connection.clientType === 'gui'
    // The owner holds a window's send to the rule for a chat's first message, as for its own.
    if (method === 'orchestrator.send' && fromWindow)
      owner[ROUTED_SEND_WINDOW_KEY] = ctx.connection.capabilities.has(FIRST_SEND_BINDING_CAPABILITY) ? 'binds' : 'older'
    // A secret card is answered by a person at a window, as on the computer that runs the thread; never the command line.
    if (SECRET_CARD_ANSWERS.has(method) && !fromWindow) throw new DomainRpcError('forbidden', 'Answer it in a Mousse window.')
    // Extensions are installed and configured by a person at a window, on whichever computer.
    // Syncing the catalogs may turn off what they withdraw, so it is a person's too.
    if (method.startsWith('extensions.') && (row.capability === 'write' || method === 'extensions.syncCatalog') && !fromWindow)
      throw new DomainRpcError('forbidden', 'Extensions are installed and configured from a Mousse window.')
    // An extension there signs in to Google in the browser here (`remoteGoogleSignIns.ts`).
    if (method === SIGN_IN_STARTS || method === SIGN_IN_FINISHES) {
      if (owner.callback !== undefined || owner.code !== undefined) throw new DomainRpcError('invalid_params', 'The browser’s answer is this computer’s to bring.')
      const call = (called: string, calledWith: Record<string, unknown>, signal?: AbortSignal) => this.client.call(node, called, calledWith, signal ? { signal } : {})
      return {
        result: await (method === SIGN_IN_STARTS
          ? this.signIns.start(node, owner, call, ctx.connection?.lifetime)
          : this.signIns.finish(node, owner, call))
      }
    }
    if (method === SIGN_IN_CANCELS) this.signIns.cancel(node, owner)
    // A held chain's answer is a person's at a window only: the owner takes a routed one only with this mark.
    if (method === 'threads.chainHold' && fromWindow) owner[ROUTED_SEND_WINDOW_KEY] = 'person'

    if (method === 'thread.snapshot') {
      const threadId = owner.threadId as string
      return { result: await this.attached.snapshot(node, threadId) }
    }
    if (method === 'git.cancelOperation' || method === 'sourceControl.cancelClone') return { result: this.cancelGit(ctx, owner, node, method) }
    // Input and resizes are numbered and go one at a time, in the window's order (see `AttachedTerminals.input`).
    if (row.sequenced)
      return {
        result: await this.terminals.input(
          node,
          terminalOwnerOf(row, owner),
          owner.ptyId as string,
          method as 'pty.write' | 'pty.resize',
          owner,
          ctx.connection?.lifetime ? { signal: ctx.connection.lifetime } : {}
        )
      }

    const progress = GIT_PROGRESS.has(method) ? this.followGit(ctx.connection, owner) : undefined
    // A terminal's tab may close while this call is out: its reply then does not start reading the terminal again.
    const fence = method.startsWith('pty.') && typeof owner.ptyId === 'string' ? this.terminals.fence(node, owner.ptyId) : undefined
    let raw: unknown
    try {
      raw = await this.client.call(node, method, owner, {
        idem: this.idemOf(method, params),
        ...(progress ? { onProgress: progress.heard } : {}),
        // The window that asked going away (or switching profile) ends the call; a clone goes on, as one here does.
        ...(ctx.connection?.lifetime && method !== 'sourceControl.clone' ? { signal: ctx.connection.lifetime } : {})
      })
    } catch (error) {
      // A terminal that is not there any more has nothing left to read.
      if ((method === 'pty.kill' || method === 'pty.bot.kill') && error instanceof DomainRpcError && error.code === 'pty_not_found')
        this.terminals.forget(node, owner.ptyId as string)
      // A picture the window draws from the reply, which the computer says the reply does not show: one from before it
      // read HTML and reference-style pictures. It is to be updated, not a file that is gone.
      if (method === 'thread.replyImage' && error instanceof DomainRpcError && error.code === 'image_not_found') {
        const version = (await this.client.versionsOrRefusal(node, ctx.connection?.lifetime).catch(() => undefined))?.[method]
        if (version !== undefined && version < REPLY_IMAGE_MARKUP_SINCE) throw computerOutdated(this.computer(node), method)
      }
      throw error
    } finally {
      progress?.over()
    }
    if (method.startsWith('pty.')) this.readTerminals(node, method, row, owner, raw, fence)
    // A person's send from here moves the thread to the front of its group, as it does on its own computer.
    if (SENDS.has(method) && typeof params.threadId === 'string') this.lists?.noteSent(params.threadId)
    let result = qualifyRoutedResult(method, raw, context)
    if (isRecord(result)) result = this.withListedThreads(node, this.withLocalLists(ctx, method, result))
    // The automation a change answers with is named the way this computer names it.
    if (method.startsWith('scheduled.') && isRecord(result) && isRecord(result.job) && typeof result.job.id === 'string')
      result = { ...result, job: { ...result.job, id: qualifyId(node, result.job.id) } }
    return { result }
  }

  /**
   * What a terminal call of this computer's window means for reading the terminal's output: a terminal that was
   * opened, or found alive, starts to be read; one that was stopped is let go of. The output follows on its own
   * stream, so these never wait for it. A list starts no stream: the window reads only the terminals it shows, and
   * asks about each (`pty.isAlive`), which starts its stream; one it leaves out (an agent's, a tab closed here) is
   * never read.
   */
  private readTerminals(
    node: NodeId,
    method: string,
    row: RoutedRow,
    owner: Record<string, unknown>,
    raw: unknown,
    fence: number | undefined
  ): void {
    // The terminal's owner there: its thread, or a bot's owner key (`pty.bot.*`).
    const threadId = terminalOwnerOf(row, owner)
    if (!isRecord(raw)) return
    switch (method) {
      case 'pty.create':
      case 'pty.bot.create':
        if (typeof raw.ptyId === 'string')
          // Opened here: its input counts from 0.
          this.terminals.ensure(node, threadId, raw.ptyId, typeof owner.agentId === 'string' ? owner.agentId : undefined, 0, true)
        break
      case 'pty.isAlive':
      case 'pty.bot.isAlive':
      case 'pty.lookup':
        if (raw.alive === true && typeof owner.ptyId === 'string')
          this.terminals.ensure(node, threadId, owner.ptyId, typeof raw.agentId === 'string' ? raw.agentId : undefined, typeof raw.lastSeq === 'number' ? raw.lastSeq : undefined, false, fence)
        break
      case 'pty.kill':
      case 'pty.bot.kill':
        if (typeof owner.ptyId === 'string') this.terminals.forget(node, owner.ptyId)
        break
    }
  }

  /**
   * The computer a call names without naming a thread: `threads.create { node }`, `composer.options { node }`, and a
   * bot's terminal there (`pty.bot.create { botId, node }`). A bot's terminal call without `node` is this computer's.
   */
  private targetNode(row: RoutedRow | undefined, params: Record<string, unknown>): string | undefined {
    if ((row?.target !== 'computer' && row?.target !== 'bot') || typeof params.node !== 'string') return undefined
    if (!isId('node', params.node)) throw new DomainRpcError('invalid_params', 'node is not a computer.')
    return params.node
  }

  /** What the owner is asked: its own ids, and none of the keys that only name this computer's binding. */
  private ownerParams(
    method: string,
    row: RoutedRow,
    given: Record<string, unknown>,
    context: QualifyContext
  ): Record<string, unknown> {
    const params: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(given)) {
      if (value === undefined || key === 'node') continue
      if (LOCAL_BINDING_KEYS.includes(key)) continue
      // A window labels a send `gui` and the command line `cli`; the owner decides the source of a routed call itself.
      if (key === 'source' && (value === 'gui' || value === 'cli')) continue
      // How many messages the app opens a thread with. A routed thread's snapshot comes from the stream this
      // computer reads (`AttachedThreads.snapshot`), which already holds the newest messages; older ones page in.
      if (key === 'newest' && method === 'thread.snapshot') continue
      // Set by this router below, never taken from a window.
      if (key === ROUTED_SEND_WINDOW_KEY && (method === 'orchestrator.send' || method === 'threads.chainHold')) continue
      // Only this computer's daemon marks a call as an agent's (remote subagents); a window is a person, so a window that
      // names the key is refused, not passed through (the key is in the row, so the check below would let it go).
      if (key === ROUTED_AGENT_KEY || key === ROUTED_AGENT_BOT_KEY || key === ROUTED_AGENT_CHAIN_KEY || key === ROUTED_AGENT_JOIN_KEY)
        throw new DomainRpcError('invalid_params', `${method} does not take ${key} from a window: only this computer's agents' calls are marked.`)
      // The owner answers a send once the turn is admitted, however long the turn runs.
      if (key === 'await' && method === 'orchestrator.send') continue
      if (key === 'clientRequestId' && CLIENT_REQUEST_ID_IS_IDEM_ONLY.has(method)) continue
      // Numbers belong to the router: a window never picks one.
      if (routedKeyForbidden(row, key) || !row.keys.includes(key) || (key === 'seq' && row.sequenced))
        throw new DomainRpcError('invalid_params', `${method} does not take ${key} for a thread on another computer.`)
      // A chat message's references and thread links name threads the way the owner does; other text goes as written.
      params[key] = typeof value === 'string' && MESSAGE_TEXT_PARAMS[method] === key ? outgoingMessageText(value, context) : value
    }
    return params
  }

  private idemOf(method: string, params: Record<string, unknown>): string | undefined {
    if (typeof params.clientRequestId === 'string' && params.clientRequestId) return params.clientRequestId
    if (REQUEST_ID_IS_IDEM.has(method) && typeof params.requestId === 'string' && params.requestId)
      return params.requestId
    return undefined
  }

  /** Re-adds the lists a local result carries; the owner's own lists are not sent. */
  private withLocalLists(
    ctx: HandlerContext,
    method: string,
    result: Record<string, unknown>
  ): Record<string, unknown> {
    const { services } = this.options
    const out = { ...result }
    // A list version names a snapshot of one daemon's store: the other computer's means nothing to this one's windows.
    delete out.version
    if (RESULT_WITH_THREADS.has(method)) {
      const { threads, version } = services.threads.listAllThreadsVersioned()
      out.threads = listedThreadsFor(ctx, threads)
      out.version = version
    }
    if (RESULT_WITH_PROJECTS.has(method)) out.projects = listedProjectsFor(ctx, services.projects.listProjects())
    return out
  }

  /**
   * The threads a result carries (`thread`, and the new one of a fork) as this computer lists them: the owner's copy
   * says nothing of which computer runs it, of its place here, or of whether that computer can be reached, so a window
   * that stores it would show the thread as one of its own. A thread the merged lists hold keeps its row's place;
   * one they do not hold yet (just made) still names its computer. The answer itself shows that computer can be reached
   * and still shares the thread, so neither the row's offline nor its not-shared mark carries over (a row read from the
   * cache would otherwise show the thread offline until the next list arrives).
   */
  private withListedThreads(node: NodeId, result: Record<string, unknown>): Record<string, unknown> {
    let out = result
    for (const key of ['thread', 'fork'] as const) {
      const thread = out[key]
      if (!isRecord(thread) || typeof thread.id !== 'string') continue
      const ref = parseQualifiedId(thread.id)
      if (ref?.node !== node) continue
      const { offline: _offline, notShared: _notShared, ...rest } = thread
      const row = this.lists?.row(thread.id)
      // The bot here that started it, which the lists name on its row (`MergedLists.withBot`), stays named.
      const listed = row ? { ...rest, node, order: row.order, ...(row.startedByBot ? { startedByBot: row.startedByBot } : {}) } : { ...rest, node }
      out = { ...out, [key]: listed }
    }
    return out
  }

  // ------------------------------------------------------------------ Git progress

  /** A Git action a window starts on another computer: its progress goes to that window alone, which alone can stop it. */
  private followGit(
    connection: NonNullable<HandlerContext['connection']>,
    owner: Record<string, unknown>
  ): { heard(data: unknown): void; over(): void } | undefined {
    const { operationId } = owner
    if (typeof operationId !== 'string' || !connection.emitConnectionEvent) return undefined
    this.git.set(operationId, connection.id)
    return {
      heard: (data) => void connection.emitConnectionEvent?.('git.operation', data).catch(() => undefined),
      over: () => void this.git.delete(operationId)
    }
  }

  /** Only the window that started a Git action can stop it; any other is told it is not running. */
  private cancelGit(
    ctx: HandlerContext,
    owner: Record<string, unknown>,
    node: NodeId,
    method: string
  ): unknown {
    const operationId = typeof owner.operationId === 'string' ? owner.operationId : undefined
    if (!operationId || !ctx.connection || this.git.get(operationId) !== ctx.connection.id) return { cancelled: false }
    return this.client
      .call(node, method, owner, ctx.connection.lifetime ? { signal: ctx.connection.lifetime } : {})
      .catch((error: unknown) => {
        throw translateNetError(error, this.computer(node), method) ?? error
      })
  }

  // ------------------------------------------------------------------ files on a message

  /** What a message to a thread of `node` may carry as files, from the versions it advertises (read once per session). */
  async threadFiles(ctx: HandlerContext, node: string): Promise<RoutedFilesSupport> {
    if (!isId('node', node)) throw new DomainRpcError('invalid_params', 'node is not a computer.')
    if (!this.enabled()) throw computerOffline(this.computer(node as NodeId))
    if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
    const cutOff = this.cutOff(node as NodeId)
    if (cutOff) throw computerNeedsUpdate(this.computer(node as NodeId), cutOff)
    return routedFilesSupport(await this.client.versionsOrRefusal(node as NodeId, ctx.connection.lifetime))
  }

  // ------------------------------------------------------------------ views

  async focus(
    ctx: HandlerContext,
    threadId: string,
    focused: boolean
  ): Promise<{ routed: boolean; focused: boolean }> {
    const ref = parseQualifiedId(threadId)
    if (!ref || !this.enabled()) return { routed: false, focused: false }
    if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
    if (ref.node === this.selfNode())
      throw new DomainRpcError('invalid_params', 'That thread is on this computer. Use its own id.')
    const lease = ctx.connection.id
    if (!focused) {
      this.attached.unfocus(lease, ref.node as NodeId, ref.id)
      return { routed: true, focused: false }
    }
    // The lease ends with the window's binding: when the window closes or switches to another profile its
    // signal aborts, and this profile's attachments stop forwarding for it.
    const lifetime = ctx.connection.lifetime
    if (lifetime) {
      if (lifetime.aborted) return { routed: true, focused: false }
      if (!this.watched.has(lifetime)) {
        this.watched.add(lifetime)
        lifetime.addEventListener('abort', () => this.attached.dropLeases(lease), { once: true })
      }
    }
    if (this.unknown(ref.node as NodeId)) throw unknownComputer(ref.node)
    const cutOff = this.cutOff(ref.node as NodeId)
    if (cutOff) throw computerNeedsUpdate(this.computer(ref.node as NodeId), cutOff)
    // A thread opened here notifies for the next seven days.
    this.lists?.noteOpened(threadId)
    this.attached.focus(lease, ref.node as NodeId, ref.id)
    return { routed: true, focused: true }
  }

  inViewOf(connectionId: string, threadId: string): boolean {
    const ref = parseQualifiedId(threadId)
    return !!ref && this.attached.holds(connectionId, ref.node as NodeId, ref.id)
  }

  connectionClosed(id: string): void {
    this.attached.dropLeases(id)
    for (const [operation, connection] of this.git) if (connection === id) this.git.delete(operation)
  }

  // ------------------------------------------------------------------ a thread's browser

  /** One picture of the browser of a thread on another computer, for a window here (`threads.remote.browserView`). */
  async browserView(ctx: HandlerContext, threadId: string, tabId?: string): Promise<RemoteBotBrowserViewResult> {
    const { node, id } = await this.browserTarget(ctx, threadId)
    return this.browsers!.view(node, id, tabId, ctx.connection?.lifetime)
  }

  /** Take, hand back, or one input on that browser (`threads.remote.browserControl`); sent once, never again. */
  async browserControl(ctx: HandlerContext, params: { threadId: string; tabId: string; epoch: number; documentVersion: number } & RemoteBotBrowserControlAction): Promise<RemoteBotBrowserControl> {
    const { node, id } = await this.browserTarget(ctx, params.threadId)
    const { threadId: _threadId, ...rest } = params
    return this.browsers!.control(node, id, rest, ctx.connection?.lifetime)
  }

  /** The computer a window's thread browser call goes to, under the checks every routed call of a window has. */
  private async browserTarget(ctx: HandlerContext, threadId: string): Promise<{ node: NodeId; id: string }> {
    if (ctx.connection?.clientType !== 'gui' || ctx.connection.bridgeCaller)
      throw new DomainRpcError('forbidden', 'Only a Mousse window can use another computer’s thread browser.')
    const ref = parseQualifiedId(threadId)
    if (!ref) throw new DomainRpcError('invalid_params', 'That thread is on this computer. Open its browser here.')
    const node = ref.node as NodeId
    if (node === this.selfNode()) throw new DomainRpcError('invalid_params', 'That thread is on this computer. Use its own id.')
    if (!this.enabled()) throw computerOffline(this.computer(node))
    if (!routesForPerson(ctx.connection)) throw onlyThisComputer()
    if (this.unknown(node)) throw unknownComputer(node)
    const computer = this.computer(node)
    const cutOff = this.cutOff(node)
    if (cutOff) throw computerNeedsUpdate(computer, cutOff)
    // A computer before thread browsers has no `browser.view.get`: it is said to need an update before a stream opens.
    const versions = await this.client.versionsOrRefusal(node, ctx.connection?.lifetime)
    if (!this.browsers || versions?.['browser.view.get'] === undefined || versions['browser.view.hold'] === undefined)
      throw new DomainRpcError('computer_outdated', `Update Mousse on ${computer.name} to watch its threads’ browsers here.`, { node, name: computer.name, method: 'browser.view.get' })
    return { node, id: ref.id }
  }

  close(): void {
    this.browsers?.close()
    this.signIns.dispose()
    this.offClosed?.()
    this.offStatus?.()
    this.offFull?.()
    this.attached.close()
    this.terminals.close()
    this.git.clear()
  }
}

/** The owner key of the terminal a call acts on there: its thread, or the bot's (`botTerminalOwner`) on a bot's row. */
function terminalOwnerOf(row: RoutedRow, owner: Record<string, unknown>): string {
  return row.target === 'bot' ? botTerminalOwner(String(owner.botId)) : (owner.threadId as string)
}

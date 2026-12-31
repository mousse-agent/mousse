import { isUnreachedCode } from '../../../shared/bridge/computerErrors'
import type { LiveBatch } from '../../../shared/bridge/live'
import type { LiveReader, LiveState } from '../../../shared/bridge/liveReader'
import { qualifyRoutedEvent, qualifyRoutedResult, type QualifyContext } from '../../../shared/bridge/routedIds'
import type { QualifiedEventType } from '../../../shared/bridge/refDeclarations'
import { NetError, type NodeId } from '../../../shared/net'
import { qualifyId } from '../../../shared/threadRef'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { REMOTE_COPY_MAX_BYTES, type SqliteRemoteLists } from '../../net/store/remoteLists'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { newestMessages } from '../../protocol/transcriptPaging'
import type { ProtocolEventType } from '../../protocol/types'
import { placeOfComputer } from '../../refs/threadRefs'
import { computerOffline, isOwnersNo, translateNetError, type ComputerRef } from './computerErrors'
import type { RoutedClient } from './RoutedClient'
import { RemoteThreadView, type ViewChange } from './threadView'

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const IDLE_MS = 10 * 60_000
const PER_COMPUTER = 16
const IN_TOTAL = 32
/** How long a read waits for the first state of a thread. */
const READY_MS = 15_000
/** How often the copy of a thread that stays open is written. */
const SAVE_MS = 60 * 60_000

/** The event that tells windows whether a thread of another computer shows a copy that may be out of date. */
export const FRESHNESS_EVENT = 'thread.freshness'

export interface AttachedThreadsOptions {
  services: MmsProfileServices
  client: Pick<RoutedClient, 'follow' | 'call' | 'sending'>
  /** The newest page of the threads read here, kept for when their computer cannot be reached. */
  copies: Pick<SqliteRemoteLists, 'copy' | 'saveCopy' | 'dropCopy'>
  self(): string | undefined
  computer(node: NodeId): ComputerRef
  /**
   * The thread's row as the merged lists hold it (by its qualified id), or undefined when they do not list it. A copy
   * is kept and shown only of a thread they list as shared, not archived and with no expiry.
   */
  listed(qualified: string): Json | undefined
  idleMs?: number
  maxPerComputer?: number
  maxTotal?: number
}

/** What windows were told of a thread's prompts and turn, so a resync can put right what differs. */
interface Told {
  questions: string[]
  active: boolean
}

interface Attachment {
  node: NodeId
  /** The thread's id on its own computer. */
  threadId: string
  qualified: string
  view: RemoteThreadView
  reader?: LiveReader
  /** What the reader's state was when windows were last told. */
  state: LiveState
  /** What is shown came from the copy on disk. */
  copied: boolean
  /** When what is shown was last known to be what its computer shows; not kept while it is. */
  since?: number
  /** Windows were given its transcript, so what they show is out of date whenever the view is not live. */
  shown: boolean
  /** It was live, or could not be read, before: windows may have missed what changed in the thread's folder since. */
  mayHaveMissed?: boolean
  /** The sequence of the newest event pushed to this computer's windows for the thread, once applied. */
  revision: number
  lastUsed: number
  idle?: ReturnType<typeof setTimeout>
  /** Runs while the thread changed since its copy was last written. */
  saveTimer?: ReturnType<typeof setTimeout>
  dropped: boolean
  /** Reads waiting for the first state, told when it is in or cannot be had. */
  waiting: Set<() => void>
  /**
   * The newest agents and tasks a notice brought, numbered (`AttachedThreads.registryClock`) so a read can tell one
   * that came while it asked the owner for them: that one is newer than the owner's answer.
   */
  registry: Map<'agents' | 'tasks', { list: unknown[]; at: number }>
  toldFreshness?: string
}

/** A local protocol event for a thread of another computer. */
interface LocalEvent {
  type: ProtocolEventType
  data: unknown
  threadId?: string
}

/**
 * The threads of other computers that windows of this one have in view, or had in the last ten minutes: a live view
 * of each (`docs/plans/live-views.md`), kept as a `RemoteThreadView`.
 *
 * - A window that keeps a thread in view holds a lease on it (`threads.focus`). Two windows share one view. A thread
 *   nobody has in view is followed for ten minutes more, then let go.
 * - Of the threads nobody has in view, the one used longest ago gives way: to a new one when 16 threads of a computer
 *   are followed, or 32 in all, and to anything that stays open and finds no place on the connection (`givePlace`).
 *   Going back to it shows the copy kept of it, and then the live thread. One in view never gives way, nor does one a
 *   message or an answer is on its way to.
 * - Windows are given each change of a thread in view as the event its own computer's windows get, with ids qualified,
 *   and the whole transcript after anything was missed. Of a thread nobody has in view only settled changes are pushed
 *   into this daemon's ring, so it cannot push the ring past the point where a window has to ask for everything again.
 */
export class AttachedThreads {
  private readonly threads = new Map<string, Attachment>()
  private readonly leases = new Map<string, Set<string>>()
  private closed = false
  /** Numbers the agents and tasks the notices bring (`Attachment.registry`). */
  private registryClock = 0

  constructor(private readonly options: AttachedThreadsOptions) {}

  private key(node: NodeId, threadId: string): string {
    return `${node}|${threadId}`
  }

  /** Whether the connection `lease` holds the thread in view (`focus`). */
  holds(lease: string, node: NodeId, threadId: string): boolean {
    return this.leases.get(lease)?.has(this.key(node, threadId)) ?? false
  }

  private focused(attachment: Attachment): boolean {
    const key = this.key(attachment.node, attachment.threadId)
    for (const held of this.leases.values()) if (held.has(key)) return true
    return false
  }

  private context(node: NodeId): QualifyContext {
    return { node, self: this.options.self(), placeOf: (id) => placeOfComputer(this.options.services, id) }
  }

  // ------------------------------------------------------------------ leases

  focus(lease: string, node: NodeId, threadId: string): void {
    const held = this.leases.get(lease) ?? new Set()
    this.leases.set(lease, held.add(this.key(node, threadId)))
    this.obtain(node, threadId)
  }

  unfocus(lease: string, node: NodeId, threadId: string): void {
    const key = this.key(node, threadId)
    const held = this.leases.get(lease)
    held?.delete(key)
    if (held && !held.size) this.leases.delete(lease)
    const attachment = this.threads.get(key)
    if (attachment) this.touch(attachment)
  }

  /** The window is gone: every lease it held ends. */
  dropLeases(lease: string): void {
    const held = this.leases.get(lease)
    this.leases.delete(lease)
    for (const key of held ?? []) {
      const attachment = this.threads.get(key)
      if (attachment) this.touch(attachment)
    }
  }

  /** The threads that are followed, for tests and the device screens. */
  state(): Array<{ node: NodeId; threadId: string; focused: boolean; attached: boolean }> {
    return [...this.threads.values()].map((attachment) => ({
      node: attachment.node,
      threadId: attachment.threadId,
      focused: this.focused(attachment),
      attached: attachment.reader?.state === 'live'
    }))
  }

  // ------------------------------------------------------------------ attachments

  /** The thread as it is followed here, from now on if it was not. A use of it asks again now for one that waits to. */
  private obtain(node: NodeId, threadId: string): Attachment {
    const key = this.key(node, threadId)
    const known = this.threads.get(key)
    if (known) {
      this.touch(known)
      known.reader?.retry()
      return known
    }
    this.makeRoom(node)
    const attachment: Attachment = {
      node,
      threadId,
      qualified: qualifyId(node, threadId),
      view: new RemoteThreadView(),
      state: 'loading',
      copied: false,
      shown: false,
      revision: 0,
      lastUsed: Date.now(),
      dropped: false,
      waiting: new Set(),
      registry: new Map()
    }
    this.threads.set(key, attachment)
    this.touch(attachment)
    attachment.reader = this.options.client.follow(
      node,
      { kind: 'thread', threadId },
      {
        apply: (batch, live) => this.take(attachment, batch, live),
        notice: ({ type, data }) => this.notice(attachment, type, data),
        changed: () => this.readerChanged(attachment)
      }
    )
    attachment.state = attachment.reader.state
    return attachment
  }

  /** Lets one go for a new one when `node` or this computer is full. */
  private makeRoom(node: NodeId): void {
    const { maxPerComputer = PER_COMPUTER, maxTotal = IN_TOTAL } = this.options
    const here = (item: Attachment): boolean => item.node === node
    if ([...this.threads.values()].filter(here).length >= maxPerComputer) this.dropOldest(here)
    if (this.threads.size >= maxTotal) this.dropOldest(() => true)
  }

  /** The connection to `node` has no place for something that stays open: a live view it can do without gives up its own. */
  givePlace(node: NodeId): void {
    this.dropOldest((item) => item.node === node && item.state === 'live')
  }

  /** Lets go of the one used longest ago that nobody has in view, waits for or sends to. */
  private dropOldest(of: (item: Attachment) => boolean): void {
    let oldest: Attachment | undefined
    for (const item of this.threads.values())
      if (
        of(item) &&
        (!oldest || item.lastUsed < oldest.lastUsed) &&
        !item.waiting.size &&
        !this.focused(item) &&
        !this.options.client.sending(item.node, item.threadId)
      )
        oldest = item
    if (oldest) this.drop(oldest)
  }

  private touch(attachment: Attachment): void {
    attachment.lastUsed = Date.now()
    if (attachment.idle) clearTimeout(attachment.idle)
    attachment.idle = undefined
    if (this.focused(attachment) || this.closed) return
    attachment.idle = setTimeout(() => {
      if (!this.focused(attachment)) this.drop(attachment)
    }, this.options.idleMs ?? IDLE_MS)
    attachment.idle.unref?.()
  }

  private drop(attachment: Attachment): void {
    if (attachment.idle) clearTimeout(attachment.idle)
    this.save(attachment)
    attachment.dropped = true
    this.threads.delete(this.key(attachment.node, attachment.threadId))
    attachment.reader?.close()
    this.wake(attachment)
  }

  // ------------------------------------------------------------------ what the view says

  private readerChanged(attachment: Attachment): void {
    const state = attachment.reader?.state
    if (!state || attachment.dropped) return
    if (attachment.state === 'live' && state !== 'live') attachment.since = Date.now()
    if (attachment.state !== 'loading' || attachment.reader?.error) attachment.mayHaveMissed = true
    attachment.state = state
    if (state === 'refused' && isOwnersNo(attachment.reader?.error?.code)) {
      this.dropCopy(attachment)
      attachment.view = new RemoteThreadView()
      attachment.copied = false
    }
    this.wake(attachment)
    this.tellFreshness(attachment)
  }

  private wake(attachment: Attachment): void {
    for (const look of [...attachment.waiting]) look()
  }

  /** What the windows were last told of the prompts and the turn. */
  private told(attachment: Attachment): Told | undefined {
    const known = attachment.view.read()
    return (
      known && {
        questions: known.pendingQuestions.map((row) => String(row.requestId)),
        active: known.activeTurn.active === true
      }
    )
  }

  private take(attachment: Attachment, batch: LiveBatch, live: boolean): void {
    const { view, shown } = attachment
    const before = this.told(attachment)
    const events: LocalEvent[] = []
    if ('full' in batch) {
      view.install(batch.full)
      attachment.copied = false
    } else
      for (const { type, data } of batch.changes)
        events.push(...this.translate(attachment, type, data, view.apply(type, data)))
    const caughtUp = 'full' in batch || (!live && batch.changes.length > 0)
    if (!this.focused(attachment)) for (const event of events) isSettled(event) && this.push(attachment, event)
    else if (caughtUp) {
      this.pushResync(attachment, before)
      // A connection that failed meanwhile and has been tried again since is not reported.
      if (view.read()?.connectionFailed)
        for (const event of events) event.type === 'connection.failed' && this.push(attachment, event)
    } else for (const event of events) this.push(attachment, event)
    // The notices sent while the view was not live are lost, so what they bring is read again. What is in the thread's
    // folder is not on the first open: the window has just read it, and its computer says so once itself, as soon as it
    // watches the folder (`ThreadSource`).
    const missed = !live && this.focused(attachment)
    if (missed && attachment.mayHaveMissed)
      for (const event of this.translate(attachment, 'files.changed', { changed: ['folder', 'files', 'git', 'search'] }, {}))
        this.push(attachment, event)
    attachment.revision = this.sequence()
    if (missed && shown) void this.readRegistries(attachment)
    if (events.length || 'full' in batch) this.saveSoon(attachment)
  }

  private notice(attachment: Attachment, type: string, data: unknown): void {
    const registry = type === 'agents.updated' ? 'agents' : type === 'tasks.updated' ? 'tasks' : undefined
    if (registry && isRecord(data) && Array.isArray(data[registry]))
      attachment.registry.set(registry, { list: data[registry], at: ++this.registryClock })
    if (!this.focused(attachment)) return
    for (const event of this.translate(attachment, type, data, {})) this.push(attachment, event)
    attachment.revision = this.sequence()
  }

  private sequence(): number {
    return this.options.services.protocolSequence()
  }

  private push(attachment: Attachment, event: LocalEvent): void {
    this.options.services.events.emit({
      channel: 'protocol:event',
      data: {
        type: event.type,
        data: event.data,
        threadId: event.threadId ?? attachment.qualified
      }
    })
  }

  /** The events a window of this computer is given for one change or notice. */
  private translate(attachment: Attachment, type: string, data: unknown, change: ViewChange): LocalEvent[] {
    const context = this.context(attachment.node)
    const owner = attachment.threadId
    const event = (eventType: ProtocolEventType & QualifiedEventType, value: unknown): LocalEvent => ({
      type: eventType,
      data: qualifyRoutedEvent(eventType, value, context)
    })
    if (!isRecord(data)) return []
    switch (type) {
      // A message that was added and updated in one batch comes as its last update.
      case 'thread.message':
      case 'thread.message-updated':
        return [event(change.added ? 'thread.message' : 'thread.message-updated', { message: data.message })]
      case 'queue.updated':
        return [event(type, { items: data.items })]
      case 'turn.steered':
        return [event(type, { text: data.text })]
      case 'questions.updated':
        return [
          ...(change.questions?.added ?? []).map((row) => event('questions.pending', { threadId: owner, ...row })),
          ...(change.questions?.removed ?? []).map((requestId) =>
            event('questions.cleared', { requestId, threadId: owner })
          )
        ]
      // The thread's secret cards changed there: windows read them again (`secrets.requests.list`, routed). `opened` is
      // announced as a question is; nothing else travels.
      case 'secrets.requests.changed':
        return [{ type, data: { threadId: attachment.qualified, ...(data.opened === true ? { opened: true } : {}) } }]
      case 'subagents.updated': {
        const parent = typeof data.parentThreadId === 'string' ? data.parentThreadId : owner
        return [{ ...event(type, { parentThreadId: parent }), threadId: qualifyId(attachment.node, parent) }]
      }
      case 'turn.started':
      case 'turn.completed':
      case 'turn.interrupted':
      case 'turn.aborted':
      case 'turn.state':
      case 'connection.failed':
      case 'agents.updated':
      case 'tasks.updated':
      case 'pullRequests.updated':
      case 'actions.updated':
      case 'workspace.updated':
      case 'files.changed':
      case 'thread.title-generation-failed':
      // The whole picture, each time.
      case 'thread.backgroundWork':
      case 'voice.ask':
        return [event(type, { threadId: owner, ...data })]
      // `thread.metadata`: the thread's row is a row of the merged lists, which follow it on their own.
      default:
        return []
    }
  }

  /** After a full state, or changes that were missed: windows are given the transcript, queue, prompts and turn again. */
  private pushResync(attachment: Attachment, before?: Told): void {
    const state = attachment.view.read()
    if (!state) return
    attachment.shown = true
    const context = this.context(attachment.node)
    const owner = attachment.threadId
    const push = (type: ProtocolEventType & QualifiedEventType, data: unknown): void =>
      this.push(attachment, { type, data: qualifyRoutedEvent(type, data, context) })
    push('thread.messages', {
      messages: state.messages,
      replace: true,
      // A long thread's older part is still there to load: the window keeps its "Load earlier messages".
      ...(state.earlier !== undefined ? { earlier: state.earlier } : {})
    })
    push('queue.updated', { items: state.queue })
    const now = new Set(state.pendingQuestions.map((row) => String(row.requestId)))
    // A prompt the window still shows that has gone away is cleared.
    for (const requestId of before?.questions ?? [])
      if (!now.has(requestId)) push('questions.cleared', { requestId, threadId: owner })
    for (const row of state.pendingQuestions) push('questions.pending', { threadId: owner, ...row })
    const active = state.activeTurn.active === true
    if (active && !before?.active) push('turn.started', { threadId: owner })
    else if (!active && before?.active) push('turn.completed', { threadId: owner })
    if (state.turnState) push('turn.state', state.turnState)
    push('subagents.updated', { parentThreadId: owner })
    // A secret card may have opened or gone meanwhile: windows read the open ones again.
    this.push(attachment, { type: 'secrets.requests.changed', data: { threadId: attachment.qualified } })
  }

  /**
   * Tells windows whether the thread shows a copy that may be out of date (`cached`), since when, and whether the
   * newest is being asked for (`refreshing`). Only a change is told, unless `always`.
   */
  private tellFreshness(attachment: Attachment, always = false): void {
    if (attachment.dropped || this.closed) return
    const { state, since, qualified: threadId } = attachment
    const cached = state !== 'live' && attachment.shown
    const refreshing = (state === 'loading' || state === 'catching_up') && this.focused(attachment)
    const data = cached
      ? { threadId, cached, refreshing, ...(since !== undefined ? { since } : {}) }
      : { threadId, cached }
    const told = JSON.stringify(data)
    if (!always && (told === attachment.toldFreshness || (!cached && attachment.toldFreshness === undefined))) return
    attachment.toldFreshness = told
    this.push(attachment, { type: FRESHNESS_EVENT, data })
  }

  // ------------------------------------------------------------------ reads

  /**
   * `thread.snapshot` for a thread of another computer. The transcript, queue and prompts come from the live view; a
   * routed read adds what the view does not carry (agents, tasks, terminals, activity). A thread read before answers at
   * once from the copy kept of it (`savedCopy`), and the live one replaces that when it arrives; one whose computer
   * cannot be reached is answered with what is here, marked `offline`.
   */
  async snapshot(node: NodeId, threadId: string): Promise<unknown> {
    const attachment = this.obtain(node, threadId)
    if (!attachment.view.ready) this.showCopy(attachment)
    if (attachment.view.ready) {
      if (attachment.state === 'offline') return this.answer(attachment, {}, { offline: this.options.computer(node) })
      if (attachment.copied) return this.answer(attachment, {}, { savedCopy: true })
    }
    // Agents and tasks a notice brings from here on are newer than the owner's answer, which may have been read first.
    const asked = this.registryClock
    const [extras] = await Promise.all([this.extras(attachment), this.firstState(attachment)])
    // Read after the extras, so the transcript and the queue are never older than what they say.
    return extras
      ? this.answer(attachment, { ...extras, ...this.newerRegistries(attachment, asked) })
      : this.answer(attachment, {}, { offline: this.options.computer(node) })
  }

  /** What the view does not carry: nothing while the computer is busy and the thread is here, undefined when it cannot be reached. */
  private async extras(attachment: Attachment): Promise<Json | undefined> {
    const { node, threadId } = attachment
    try {
      const read = await this.options.client.call(node, 'thread.snapshot', { threadId, transcript: false })
      return isRecord(read) ? read : {}
    } catch (error) {
      if (error instanceof DomainRpcError && isUnreachedCode(error.code)) return undefined
      // With the thread here it still shows. Without it, busy is the answer now, not after `firstState`'s wait.
      if (error instanceof DomainRpcError && error.code === 'rate_limited' && attachment.view.ready) return {}
      throw error
    }
  }

  /** The agents and tasks notices brought after `asked`, which an answer read before them must not replace. */
  private newerRegistries(attachment: Attachment, asked: number): Json {
    return Object.fromEntries(
      [...attachment.registry].filter(([, seen]) => seen.at > asked).map(([kind, seen]) => [kind, seen.list])
    )
  }

  private async readRegistries(attachment: Attachment): Promise<void> {
    const asked = this.registryClock
    const read = await this.extras(attachment).catch(() => undefined)
    if (!read || attachment.dropped || !this.focused(attachment)) return
    const newer = this.newerRegistries(attachment, asked)
    for (const kind of ['agents', 'tasks'] as const)
      if (Array.isArray(read[kind]) && !newer[kind])
        for (const event of this.translate(attachment, `${kind}.updated`, { [kind]: read[kind] }, {}))
          this.push(attachment, event)
    attachment.revision = this.sequence()
  }

  private answer(attachment: Attachment, extras: Json, marks: { savedCopy?: true; offline?: ComputerRef } = {}): Json {
    const state = attachment.view.read()!
    // The view is the newer of the two for what it carries: whether a turn runs decides whether the thread is
    // processing, and a running turn clears a connection that had failed. Other states are the owner's to say.
    const active = state.activeTurn.active === true
    const said = extras.activity
    const queued = new Set(state.queue.map((row) => String(row.id)))
    const claimed = Array.isArray(extras.claimed) ? (extras.claimed as Json[]) : []
    const body: Json = {
      ...state,
      // An item that is still queued is not also claimed.
      claimed: claimed.filter((row) => !queued.has(String(row.id))),
      agents: extras.agents ?? [],
      tasks: extras.tasks ?? [],
      ptys: extras.ptys ?? [],
      activity:
        said === undefined || said === 'processing' || said === 'idle' ? (active ? 'processing' : 'idle') : said,
      connectionFailed: state.connectionFailed || (extras.connectionFailed === true && !active),
      turnState: state.turnState ?? extras.turnState,
      turnSnapshot: extras.turnSnapshot,
      // Events with a higher number than this are not in the snapshot; the ones up to it are.
      revision: attachment.revision || this.sequence()
    }
    attachment.shown = true
    // Told each time, a current one too: the window may hold a cached one from before this daemon started.
    this.tellFreshness(attachment, true)
    return { ...(qualifyRoutedResult('thread.snapshot', body, this.context(attachment.node)) as Json), ...marks }
  }

  /**
   * Resolves once the thread is here; rejects as soon as it is known that it cannot be read now. A busy computer is asked
   * again meanwhile, as the read beside it is, which says busy when that takes too long.
   */
  private async firstState(attachment: Attachment): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let look = (): void => undefined
    try {
      await new Promise<void>((resolve, reject) => {
        look = () => {
          if (attachment.view.ready) resolve()
          else if (attachment.dropped) reject(new DomainRpcError('cancelled', 'The request was cancelled.'))
          else if (attachment.state === 'offline' || (attachment.reader?.error && attachment.reader.error.code !== 'rate_limited'))
            reject(this.failure(attachment))
        }
        timer = setTimeout(
          () => reject(attachment.reader?.error ? this.failure(attachment) : new DomainRpcError('attach_timeout', 'The thread did not arrive in time.')),
          READY_MS
        )
        attachment.waiting.add(look)
        look()
      })
    } finally {
      clearTimeout(timer)
      attachment.waiting.delete(look)
    }
  }

  /** Why the thread cannot be read now, in words a person can act on. */
  private failure(attachment: Attachment): unknown {
    const computer = this.options.computer(attachment.node)
    const error: unknown = attachment.reader?.error
    if (error === undefined) return computerOffline(computer)
    if (error instanceof NetError && error.code === 'stream_unknown')
      return new DomainRpcError('thread_not_found', 'Thread not found', { threadId: attachment.qualified })
    return translateNetError(error, computer, 'thread.snapshot') ?? error
  }

  // ------------------------------------------------------------------ the copy on disk

  /** Shows the copy kept of the thread, when there is one and it may be shown. */
  private showCopy(attachment: Attachment): void {
    const row = this.options.listed(attachment.qualified)
    if (!row) return
    if (!mayKeep(row)) return this.dropCopy(attachment)
    const copy = this.options.copies.copy(attachment.node, { thread: attachment.threadId })
    if (!copy) return
    try {
      attachment.view.install(JSON.parse(copy.data))
      attachment.copied = true
      attachment.since = copy.savedAt
    } catch {
      this.dropCopy(attachment)
    }
  }

  private dropCopy(attachment: Attachment): void {
    if (attachment.saveTimer) clearTimeout(attachment.saveTimer)
    attachment.saveTimer = undefined
    this.safely(() => this.options.copies.dropCopy(attachment.node, { thread: attachment.threadId }))
  }

  private saveSoon(attachment: Attachment): void {
    if (attachment.saveTimer) return
    attachment.saveTimer = setTimeout(() => this.save(attachment), SAVE_MS)
    attachment.saveTimer.unref?.()
  }

  /** Writes the copy of the thread, when it changed since the last one: its newest messages and its queue. */
  private save(attachment: Attachment): void {
    if (!attachment.saveTimer) return
    clearTimeout(attachment.saveTimer)
    attachment.saveTimer = undefined
    const state = attachment.view.read()
    const row = this.options.listed(attachment.qualified)
    if (!state) return
    if (!row || !mayKeep(row) || !mayKeep(state.thread)) return this.dropCopy(attachment)
    const { thread, queue, earlier } = state
    const kept = newestMessages(state.messages as Array<Json & { id: string }>, REMOTE_COPY_MAX_BYTES / 2)
    const before = isRecord(earlier) && typeof earlier.count === 'number' ? earlier.count : 0
    const data = JSON.stringify({
      thread,
      queue,
      messages: kept.messages,
      earlier: kept.earlier ? { ...kept.earlier, count: kept.earlier.count + before } : earlier
    })
    this.safely(() => this.options.copies.saveCopy(attachment.node, { thread: attachment.threadId }, data))
  }

  /** A copy that cannot be written or dropped (a full disk) is no reason to fail what the person asked for. */
  private safely(write: () => void): void {
    try {
      write()
    } catch {
      // Tried again with the next change.
    }
  }

  close(): void {
    this.closed = true
    for (const attachment of [...this.threads.values()]) this.drop(attachment)
    this.leases.clear()
  }
}

/** Whether a copy of a thread (its row, or the thread itself) may be kept and shown. */
export function mayKeep(thread: Json): boolean {
  return (
    thread.localOnly !== true &&
    thread.incognito !== true &&
    thread.notShared !== true &&
    !thread.archivedAt &&
    thread.archived !== true &&
    !thread.expiresAt
  )
}

/** Not text still being written, nor a prompt, which the lists' row says by its status. */
function isSettled({ type, data }: LocalEvent): boolean {
  if (type === 'questions.pending' || type === 'questions.cleared') return false
  return (data as { message?: { streaming?: unknown } } | undefined)?.message?.streaming !== true
}

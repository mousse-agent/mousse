import { computerFailureKindOfCode, isUnreachedCode } from '../../../shared/bridge/computerErrors'
import { qualifyRoutedEvent, qualifyRoutedResult, type QualifyContext } from '../../../shared/bridge/routedIds'
import type { QualifiedEventType } from '../../../shared/bridge/refDeclarations'
import { NetError, type NodeId, type StreamDescriptor } from '../../../shared/net'
import { qualifyId } from '../../../shared/threadRef'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { placeOfComputer } from '../../refs/threadRefs'
import type { BridgeHub } from '../hub'
import type { ThreadDisplayUpdate } from '../remote/ThreadDisplayProjection'
import { computerOffline, translateNetError, type ComputerRef } from './computerErrors'
import type { RoutedClient } from './RoutedClient'
import { RemoteThreadView, type ViewChange } from './threadView'
import type { ProtocolEventType } from '../../protocol/types'

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** The stream every computer of the user reads for the progress of the Git actions it starts. */
export const CHANNEL_ENTITY = 'mousse:channel'

const IDLE_MS = 10 * 60_000
const PER_COMPUTER = 16
const IN_TOTAL = 32
/** How long a snapshot of a thread waits for its stream to deliver the first snapshot. */
const READY_MS = 15_000
/** How long a snapshot waits, once the stream's snapshot is in, for the stream to catch up with the owner. */
const CATCH_UP_MS = 5_000
/**
 * How long windows hear nothing of a stream that says it is catching up and never says it is done, before what it
 * has so far is given to them. A stream that fails or is let go ends the wait at once.
 */
const HOLD_MS = 60_000
/**
 * A thread in view whose stream was lost is attached again after 1, 2, 4... seconds, then once a minute for as long as
 * it stays in view: a computer that has no place for the stream frees one when another of its streams goes idle, ten
 * minutes on.
 */
const RETRY_FIRST_MS = 1_000
const RETRY_MAX_MS = 60_000
/** How long the stream may stay behind where its computer said it was before it counts as no longer fed. */
const BEHIND_MS = 15_000

/** The event that tells windows whether a thread of another computer shows a copy that may be out of date. */
export const FRESHNESS_EVENT = 'thread.freshness'

/** What windows were told of a thread's prompts and turn, so a resync can put right what differs. */
interface Told {
  questions: string[]
  active: boolean
}

export interface AttachedThreadsOptions {
  services: MmsProfileServices
  hub: BridgeHub
  client: RoutedClient
  self(): string | undefined
  computer(node: NodeId): ComputerRef
  /** Progress of a Git action, from the channel stream of `node`. */
  onGit(node: NodeId, data: unknown): void
  /** The thread's own row changed on its computer (a rename, a pin...): the merged lists take it at once. */
  onMetadata?(node: NodeId, thread: Json): void
  /**
   * The thread's row as the merged lists hold it (by its qualified id), or undefined when they do not list it. A copy on
   * disk is shown while the live thread is read only for a thread they list as shared, not archived and with no expiry.
   */
  listed?(qualified: string): Json | undefined
  /** Whether a call to the computer goes out now. A computer that cannot be reached is not answered from a copy on disk first. */
  reachable?(node: NodeId): boolean
  idleMs?: number
  maxPerComputer?: number
  maxTotal?: number
}

interface Attachment {
  node: NodeId
  /** The thread's id on its own computer. */
  threadId: string
  qualified: string
  view: RemoteThreadView
  handle?: { close(): void; descriptor: StreamDescriptor }
  attaching?: Promise<void>
  /** Resolves when the stream's snapshot has been installed. */
  ready: Promise<void>
  markReady(): void
  /** The sequence of the newest event pushed to this computer's windows for the thread, once applied. */
  revision: number
  lastUsed: number
  idle?: ReturnType<typeof setTimeout>
  /** The view came from the copy kept on disk, not from the computer. */
  replica: boolean
  /** The copy on disk is shown while the live stream is first attached (`fromSavedCopy`); cleared if that fails. */
  savedCopy?: boolean
  /**
   * Windows were answered without the live stream (a whole routed read, or the copy on disk): what they
   * were told about prompts and the turn, so the stream's first snapshot can put right what differs.
   */
  served?: { questions: string[]; active: boolean }
  /** The attachment was let go of; an attach still on its way closes what it opens. */
  dropped?: boolean
  /**
   * The stream failed because the computer had no place for it (`rate_limited`): snapshots waiting for its first
   * snapshot say busy at once instead of waiting `READY_MS` for one that is not coming. Cleared by the next attach.
   */
  busy?: boolean
  /** Snapshots waiting for the stream's first snapshot, told when it fails busy. */
  readyWaiters: Set<() => void>
  /**
   * Windows whose `focus` waited for an attempt to attach that failed, by lease: the read each makes next (`snapshot`
   * with its lease) takes that failure instead of trying again. Each is used once; a new attempt clears them all, and a
   * lease that lets go its own.
   */
  focusFailed?: Map<string, unknown>
  /**
   * The newest agents and tasks the stream brought, numbered (`AttachedThreads.registryClock`) so a snapshot can tell
   * one that came while it asked the owner for them: that one is newer than the owner's answer.
   */
  registry?: Map<'agents' | 'tasks', { list: unknown[]; at: number }>
  /** Attempts to attach again since the stream last caught up. */
  retries?: number
  /** The next attempt to attach again, while the thread is in view. */
  retry?: ReturnType<typeof setTimeout>
  /**
   * The computer said it serves this one while the stream was still held or being opened (`nodeOnline`). A refusal that
   * arrives after that is older than it: the thread is attached once more instead of waiting to be told again.
   */
  servedAgain?: boolean
  /** The view may be older than the thread on its computer: its stream was lost, or is no longer fed. */
  stale?: boolean
  /** When the view was last known to hold everything the computer had (the stream caught up, or a record came live). */
  confirmedAt?: number
  /** Its stream caught up, or failed, before: windows may have missed what changed in the thread's folder since. */
  mayHaveMissed?: boolean
  /** Where the stream's last record was, to compare with where its computer says the stream is. */
  position?: { epoch: number; seq: number }
  /** A check that the stream reaches where its computer said it was. */
  behind?: ReturnType<typeof setTimeout>
  /** What windows were last told of the view's freshness, so the same is not told twice. */
  toldFreshness?: string
  /** The stream said it has caught up with the owner, and has not started to catch up again since. */
  caughtUpLive?: boolean
  /**
   * The stream is replaying what it has to catch up (the copy on disk, then what the owner has that the copy
   * lacks). Its records reach the view, not the windows: they are given the result in one resync when it is done.
   */
  catching?: {
    /** Resolves when the stream has caught up, or windows stopped waiting for it. */
    done: Promise<void>
    finish(): void
    timer?: ReturnType<typeof setTimeout>
    /** Windows hold something older than the view: what they were told, for the resync. */
    owed?: Told
    /** Changes that are not part of the transcript (agents, tasks...), the newest of each, given after the resync. */
    other: Map<string, LocalEvent>
  }
}

/** The events a resync (`pushResync`) stands for: the transcript, the queue, the prompts and the turn. */
const RESYNCED = new Set([
  'thread.message',
  'thread.message-updated',
  'thread.messages',
  'queue.updated',
  'questions.pending',
  'questions.cleared',
  'turn.started',
  'turn.completed',
  'turn.interrupted',
  'turn.aborted',
  'turn.state'
])

/** A local protocol event for a thread of another computer. */
interface LocalEvent {
  type: ProtocolEventType
  data: unknown
  threadId?: string
}

/**
 * The threads of other computers that windows of this one have in view, or had in the last ten
 * minutes. Each is attached to a stream only this computer reads, and kept as a `RemoteThreadView`.
 *
 * - A window that keeps a thread in view holds a lease on it (`threads.focus`). Two windows share
 *   one stream. A thread nobody has in view stays attached for ten minutes, then lets go.
 * - A computer keeps 16 threads attached at once, and this one 32 in all; the one used longest ago
 *   (unfocused ones first) gives way to a new one.
 * - Everything the stream says reaches the view. What reaches the windows is the events of the
 *   stream with ids qualified, pushed into this daemon's own ring: all of it for a thread in view,
 *   and only the settled records for one that is not, so a thread nobody watches cannot push the
 *   ring past the point where a window has to ask for a snapshot again.
 */
export class AttachedThreads {
  private readonly threads = new Map<string, Attachment>()
  private readonly leases = new Map<string, Set<string>>()
  private readonly channels = new Map<NodeId, Promise<void>>()
  private readonly channelHandles = new Map<NodeId, { close(): void }>()
  /** Streams being closed on the owner, by thread; a stream for the same thread is not opened until it is done. */
  private readonly closing = new Map<string, Promise<void>>()
  /** Computers that say where a stream is (`streamHead`) when it is held: one that leaves it out no longer holds it. */
  private readonly headsSeen = new Set<NodeId>()
  private closed = false
  /** Numbers the agents and tasks the streams bring (`Attachment.registry`). */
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

  async focus(lease: string, node: NodeId, threadId: string): Promise<void> {
    const key = this.key(node, threadId)
    let held = this.leases.get(lease)
    if (!held) this.leases.set(lease, (held = new Set()))
    held.add(key)
    const attachment = this.obtain(node, threadId)
    this.touch(attachment)
    // A thread read before shows its copy on disk at once; its stream is attached behind it, not waited for.
    if (!attachment.view.ready && !attachment.handle && !attachment.attaching && (await this.fromSavedCopy(attachment))) return
    // A computer that is offline keeps the lease; the thread is attached when it is back. Any other failure is tried
    // again while the thread stays in view.
    await this.attach(attachment).catch((error: unknown) => {
      // The window reads the thread next: that read is given this failure, not a second attempt (`snapshot`).
      ;(attachment.focusFailed ??= new Map()).set(lease, error)
      this.attachFailed(attachment, error)
    })
  }

  unfocus(lease: string, node: NodeId, threadId: string): void {
    const held = this.leases.get(lease)
    held?.delete(this.key(node, threadId))
    if (held && !held.size) this.leases.delete(lease)
    const attachment = this.threads.get(this.key(node, threadId))
    attachment?.focusFailed?.delete(lease)
    if (attachment && !this.focused(attachment)) this.touch(attachment)
  }

  /** The window is gone: every lease it held ends. */
  dropLeases(lease: string): void {
    const held = this.leases.get(lease)
    if (!held) return
    this.leases.delete(lease)
    for (const key of held) {
      const attachment = this.threads.get(key)
      attachment?.focusFailed?.delete(lease)
      if (attachment && !this.focused(attachment)) this.touch(attachment)
    }
  }

  /** Threads that are attached or leased, for tests and the device screens. */
  state(): Array<{ node: NodeId; threadId: string; focused: boolean; attached: boolean }> {
    return [...this.threads.values()].map((attachment) => ({
      node: attachment.node,
      threadId: attachment.threadId,
      focused: this.focused(attachment),
      attached: !!attachment.handle
    }))
  }

  // ------------------------------------------------------------------ attachments

  private obtain(node: NodeId, threadId: string): Attachment {
    const key = this.key(node, threadId)
    const known = this.threads.get(key)
    if (known) return known
    this.makeRoom(node)
    let markReady!: () => void
    const ready = new Promise<void>((resolve) => (markReady = resolve))
    const attachment: Attachment = {
      node,
      threadId,
      qualified: qualifyId(node, threadId),
      view: new RemoteThreadView(),
      ready,
      markReady,
      revision: 0,
      lastUsed: Date.now(),
      replica: false,
      readyWaiters: new Set()
    }
    this.threads.set(key, attachment)
    return attachment
  }

  /** Lets the one used longest ago go, unfocused ones first, when `node` or this computer is full. */
  private makeRoom(node: NodeId): void {
    const perComputer = this.options.maxPerComputer ?? PER_COMPUTER,
      total = this.options.maxTotal ?? IN_TOTAL
    const evict = (candidates: Attachment[]): void => {
      const [oldest] = [...candidates].sort(
        (a, b) => Number(this.focused(a)) - Number(this.focused(b)) || a.lastUsed - b.lastUsed
      )
      if (oldest) this.drop(oldest)
    }
    const here = [...this.threads.values()].filter((item) => item.node === node)
    if (here.length >= perComputer) evict(here)
    if (this.threads.size >= total) evict([...this.threads.values()])
  }

  private touch(attachment: Attachment): void {
    attachment.lastUsed = Date.now()
    if (attachment.idle) clearTimeout(attachment.idle)
    attachment.idle = undefined
    if (this.focused(attachment) || this.closed) return
    // Nobody has it in view: it stays for ten minutes, then the stream is let go.
    attachment.idle = setTimeout(() => {
      if (!this.focused(attachment)) this.drop(attachment)
    }, this.options.idleMs ?? IDLE_MS)
    attachment.idle.unref?.()
  }

  private drop(attachment: Attachment): void {
    if (attachment.idle) clearTimeout(attachment.idle)
    this.stopRetrying(attachment)
    const held = attachment.handle
    held?.close()
    attachment.handle = undefined
    attachment.dropped = true
    this.caughtUp(attachment)
    this.threads.delete(this.key(attachment.node, attachment.threadId))
    // The owner keeps the room a stream holds until it is told, or ten idle minutes pass.
    if (held) this.tellOwnerClosed(attachment)
  }

  /** Closes the stream on the owner. A stream for the same thread opens only after this is done. */
  private tellOwnerClosed(attachment: Attachment): void {
    if (this.closed) return
    const key = this.key(attachment.node, attachment.threadId)
    const closing: Promise<void> = this.options.client
      .closeStream(attachment.node, { kind: 'thread', threadId: attachment.threadId })
      .catch(() => undefined)
      .finally(() => {
        if (this.closing.get(key) === closing) this.closing.delete(key)
      })
    this.closing.set(key, closing)
  }

  /**
   * A thread in view whose stream was lost, or could not be opened, is attached again, sooner at first, then once a
   * minute for as long as it stays in view. A computer that is offline is attached when it is back (`nodeOnline`); one
   * that refuses this computer is not asked again until the next use. Windows keep what they show meanwhile, told it
   * may be out of date.
   */
  private retrySoon(attachment: Attachment, code?: string): void {
    attachment.mayHaveMissed = true
    if (this.closed || attachment.dropped) return
    const kind = code === undefined ? undefined : computerFailureKindOfCode(code)
    const outOfDate = kind === 'denied' && attachment.servedAgain
    attachment.servedAgain = false
    const waits = !outOfDate && (kind === 'offline' || kind === 'connecting' || kind === 'denied' || kind === 'update' || kind === 'not_used')
    if (waits || !this.focused(attachment)) {
      this.stopRetrying(attachment)
      this.tellFreshness(attachment)
      return
    }
    if (attachment.retry) return
    const attempt = attachment.retries ?? 0
    attachment.retries = attempt + 1
    attachment.retry = setTimeout(
      () => {
        attachment.retry = undefined
        if (this.closed || attachment.dropped || attachment.handle || attachment.attaching) return
        if (!this.focused(attachment)) return this.tellFreshness(attachment)
        void this.attach(attachment).catch((error: unknown) => this.attachFailed(attachment, error))
      },
      Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.min(attempt, 16))
    )
    attachment.retry.unref?.()
    this.tellFreshness(attachment)
  }

  private stopRetrying(attachment: Attachment): void {
    if (attachment.retry) clearTimeout(attachment.retry)
    attachment.retry = undefined
    if (attachment.behind) clearTimeout(attachment.behind)
    attachment.behind = undefined
  }

  /** The stream could not be opened: what windows hold may be out of date, and it is tried again (`retrySoon`). */
  private attachFailed(attachment: Attachment, error: unknown): void {
    attachment.savedCopy = false
    if (attachment.view.ready) attachment.stale = true
    const code = isRecord(error) || error instanceof Error ? (error as { code?: unknown }).code : undefined
    // An owner from before the stream API never has one: it is read whole, and not asked again.
    if (code === 'computer_outdated') return
    this.retrySoon(attachment, typeof code === 'string' ? code : undefined)
  }

  /**
   * The stream looks attached but its computer no longer feeds it (it said it holds no stream for this one, or the
   * stream stayed behind where it said it was): it is let go of here and attached again, the view kept meanwhile.
   */
  private reattach(attachment: Attachment): void {
    const held = attachment.handle
    if (!held || attachment.dropped || this.closed) return
    attachment.handle = undefined
    attachment.caughtUpLive = false
    attachment.stale = true
    this.stopRetrying(attachment)
    held.close()
    this.caughtUp(attachment)
    void this.attach(attachment).catch((error: unknown) => this.attachFailed(attachment, error))
    this.tellFreshness(attachment)
  }

  /** The view holds everything its computer had: windows are told it is current again. */
  private confirm(attachment: Attachment): void {
    if (attachment.replica || !attachment.handle) return
    attachment.confirmedAt = Date.now()
    attachment.mayHaveMissed = true
    // Only a stream that caught up resets the wait: one that opens and fails again at once keeps backing off.
    attachment.retries = 0
    if (!attachment.stale) return
    attachment.stale = false
    this.stopRetrying(attachment)
    this.tellFreshness(attachment)
  }

  /**
   * When the view was last known to be current: when its stream last caught up or brought a record, or, for a copy
   * this daemon has not seen current, the newest time the copy itself names. Never now for an old copy.
   */
  private cachedSince(attachment: Attachment): number | undefined {
    if (attachment.confirmedAt !== undefined) return attachment.confirmedAt
    const state = attachment.view.read()
    if (!state) return undefined
    const times = [state.thread.updatedAt, state.messages.at(-1)?.timestamp]
      .map((value) => (typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : NaN))
      .filter((value) => Number.isFinite(value))
    return times.length ? Math.max(...times) : undefined
  }

  /**
   * Tells windows whether the thread shows a copy that may be out of date (`cached`), since when it was last known
   * current, and whether it is being attached again (`refreshing`). Only a change is told, unless `always`.
   */
  private tellFreshness(attachment: Attachment, always = false): void {
    if (attachment.dropped || this.closed) return
    const cached = (attachment.stale === true || attachment.replica) && attachment.view.ready
    const since = cached ? this.cachedSince(attachment) : undefined
    const refreshing = cached && (!!attachment.retry || !!attachment.attaching) && this.focused(attachment)
    const data = cached
      ? { threadId: attachment.qualified, cached: true, refreshing, ...(since !== undefined ? { since } : {}) }
      : { threadId: attachment.qualified, cached: false }
    const told = JSON.stringify(data)
    if (!always && told === attachment.toldFreshness) return
    if (!cached && attachment.toldFreshness === undefined && !always) return
    attachment.toldFreshness = told
    this.push(attachment, { type: FRESHNESS_EVENT, data })
  }

  private attach(attachment: Attachment): Promise<void> {
    if (attachment.handle) return Promise.resolve()
    if (attachment.attaching) return attachment.attaching
    // A new attempt (a retry, the computer back online, another window's read): an earlier failure no longer stands.
    attachment.focusFailed = undefined
    const { hub, client } = this.options
    // The hub can report the stream failed before its attach has returned: that handle is not kept.
    let failed = false
    let mine: Attachment['handle']
    attachment.attaching = (async () => {
      // A stream let go of a moment ago is closed on the owner first, or the close would catch the new one.
      await this.closing.get(this.key(attachment.node, attachment.threadId))
      attachment.busy = false
      const handle = await hub.attach(
        { nodeId: attachment.node, entityId: attachment.threadId },
        (value, position) => this.onUpdate(attachment, value, position),
        (code) => {
          // The hub detached it after an error: it is attached again shortly, and by the next use. Windows are
          // given what it brought until then.
          if (mine === undefined) failed = true
          else if (attachment.handle !== mine) return
          attachment.handle = undefined
          attachment.caughtUpLive = false
          if (code === 'rate_limited') {
            attachment.busy = true
            for (const wake of [...attachment.readyWaiters]) wake()
          }
          if (attachment.view.ready) attachment.stale = true
          this.caughtUp(attachment)
          this.retrySoon(attachment, code)
        },
        {
          open: async () => {
            const opened = await client.openStream(attachment.node, {
              kind: 'thread',
              threadId: attachment.threadId
            })
            return {
              descriptor: opened.descriptor as StreamDescriptor,
              head: opened.head
            }
          }
        },
        (type, data) => this.onNote(attachment, type, data),
        (caught) => this.onCatchUp(attachment, caught)
      )
      if (this.closed || this.threads.get(this.key(attachment.node, attachment.threadId)) !== attachment) {
        handle.close()
        // Nothing else holds the stream if no newer attachment of the thread exists: the owner is told.
        if (!this.threads.has(this.key(attachment.node, attachment.threadId))) this.tellOwnerClosed(attachment)
        return
      }
      // The hub already let it go (`failed`): its error callback has asked for another attempt.
      if (failed) {
        handle.close()
        return
      }
      mine = handle
      attachment.handle = handle
      if (attachment.retry) clearTimeout(attachment.retry)
      attachment.retry = undefined
      // It caught up before its attach returned.
      if (attachment.caughtUpLive) this.confirm(attachment)
    })().finally(() => {
      attachment.attaching = undefined
    })
    this.tellFreshness(attachment)
    return attachment.attaching
  }

  /** A session with `node` opened, or it serves this computer again: the threads windows have in view there are attached again. */
  async nodeOnline(node: NodeId): Promise<void> {
    const waiting: Attachment[] = []
    for (const attachment of this.threads.values()) {
      if (attachment.node !== node || !this.focused(attachment)) continue
      if (attachment.handle || attachment.attaching) attachment.servedAgain = true
      else waiting.push(attachment)
    }
    for (const attachment of waiting) await this.attach(attachment).catch((error: unknown) => this.attachFailed(attachment, error))
  }

  // ------------------------------------------------------------------ the stream's records

  /** What the windows were last told: the view's, or what a whole read or the copy on disk gave them. */
  private told(attachment: Attachment): Told | undefined {
    const known = attachment.view.read()
    return known
      ? {
          questions: known.pendingQuestions.map((row) => String(row.requestId)),
          active: known.activeTurn.active === true
        }
      : attachment.served
  }

  private onUpdate(
    attachment: Attachment,
    update: ThreadDisplayUpdate,
    position?: { epoch: number; seq: number }
  ): void {
    if (position) attachment.position = { epoch: position.epoch, seq: position.seq }
    // A record that came live, after the stream caught up: the view was current a moment ago.
    if (attachment.handle && !attachment.catching && !attachment.stale) attachment.confirmedAt = Date.now()
    if (update.kind === 'snapshot') {
      const before = this.told(attachment)
      attachment.replica = false
      attachment.served = undefined
      attachment.savedCopy = false
      attachment.view.install(update.value)
      attachment.markReady()
      // A thread in view is given the stream's transcript as soon as it has one: the first, which a window opening
      // the thread shows before the rest of its snapshot (agents, tasks, terminals) is read; one after a whole read or
      // the offline copy; and any later one (the computer restarted, or the link was lost for long). At once, or,
      // while the stream catches up, once it has.
      if (this.focused(attachment)) {
        if (attachment.catching) attachment.catching.owed ??= before ?? { questions: [], active: false }
        else this.pushResync(attachment, before)
      }
      attachment.revision = this.sequence()
      return
    }
    this.apply(attachment, update.type, update.data, false)
  }

  private onNote(attachment: Attachment, type: string, data: unknown): void {
    this.apply(attachment, type, data, true)
  }

  private apply(attachment: Attachment, type: string, data: unknown, note: boolean): void {
    // Only a thread in view holds what it replays; one nobody has in view forwards its settled records as they come.
    const catching = attachment.catching && this.focused(attachment) ? attachment.catching : undefined
    const before = catching && !catching.owed ? this.told(attachment) : undefined
    const change = attachment.view.apply(type, data)
    const registry = type === 'agents.updated' ? 'agents' : type === 'tasks.updated' ? 'tasks' : undefined
    if (registry && isRecord(data) && Array.isArray(data[registry]))
      (attachment.registry ??= new Map()).set(registry, { list: data[registry] as unknown[], at: ++this.registryClock })
    // A thread nobody has in view forwards only settled records, never the notes.
    if (note && !this.focused(attachment)) return
    const events = this.translate(attachment, type, data, change)
    if (catching) {
      // Replayed to catch up: the view has it, and windows are given the result when the stream has caught up.
      for (const event of events) {
        if (RESYNCED.has(event.type)) catching.owed ??= before ?? { questions: [], active: false }
        // A note is live, not replayed (the outcome of a steer the window asked for).
        else if (note) this.push(attachment, event)
        // A steer replayed is history: the transcript shows it.
        else if (event.type !== 'turn.steered') catching.other.set(`${event.type}|${event.threadId ?? ''}`, event)
      }
    } else for (const event of events) this.push(attachment, event)
    attachment.revision = this.sequence()
  }

  /** The stream starts to replay what it has to catch up (`caught` false), or has caught up (true). */
  private onCatchUp(attachment: Attachment, caught: boolean): void {
    attachment.caughtUpLive = caught
    if (!caught) {
      if (attachment.catching || this.closed || attachment.dropped) return
      let finish!: () => void
      const done = new Promise<void>((resolve) => (finish = resolve))
      const catching: NonNullable<Attachment['catching']> = { done, finish, other: new Map() }
      attachment.catching = catching
      // A stream that never says it has caught up does not keep windows waiting for good.
      catching.timer = setTimeout(() => this.caughtUp(attachment), HOLD_MS)
      catching.timer.unref?.()
      return
    }
    this.caughtUp(attachment)
    // Caught up with the owner: the view is current.
    this.confirm(attachment)
  }

  /** The stream has caught up, or windows stopped waiting for it: they are given what it brought, in one step. */
  private caughtUp(attachment: Attachment): void {
    const catching = attachment.catching
    if (!catching) return
    attachment.catching = undefined
    if (catching.timer) clearTimeout(catching.timer)
    if (catching.owed && !attachment.dropped && attachment.view.ready) this.pushResync(attachment, catching.owed)
    if (!attachment.dropped)
      for (const event of catching.other.values())
        // A connection that failed and has been retried since is not reported again.
        if (event.type !== 'connection.failed' || attachment.view.read()?.connectionFailed) this.push(attachment, event)
    attachment.revision = this.sequence()
    catching.finish()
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

  /** The events a window of this computer is given for one record or note of the stream. */
  private translate(
    attachment: Attachment,
    type: string,
    data: unknown,
    change: ViewChange | undefined
  ): LocalEvent[] {
    const context = this.context(attachment.node)
    const owner = attachment.threadId
    const qualified = (eventType: QualifiedEventType, value: unknown): unknown =>
      qualifyRoutedEvent(eventType, value, context)
    switch (type) {
      case 'thread.message':
      case 'thread.message-updated':
        return isRecord(data) ? [{ type, data: qualified(type, { message: data.message }) }] : []
      case 'thread.messages':
        return isRecord(data)
          ? [
              {
                type,
                data: qualified(type, {
                  messages: change?.messages ?? data.messages,
                  ...(data.replace ? { replace: true } : {}),
                  ...(data.partial === true ? { partial: true } : {})
                })
              }
            ]
          : []
      case 'queue.updated':
        return isRecord(data) ? [{ type, data: qualified(type, { items: data.items }) }] : []
      case 'turn.started':
      case 'turn.completed':
      case 'turn.interrupted':
      case 'turn.aborted':
      case 'turn.state':
      case 'connection.failed':
        return [{ type, data: qualified(type, isRecord(data) ? { threadId: owner, ...data } : data) }]
      case 'turn.steered':
        return isRecord(data) ? [{ type, data: qualified(type, { text: data.text }) }] : []
      case 'questions.updated': {
        const out: LocalEvent[] = []
        for (const row of change?.questions?.added ?? [])
          out.push({ type: 'questions.pending', data: qualified('questions.pending', { threadId: owner, ...row }) })
        for (const requestId of change?.questions?.removed ?? [])
          out.push({ type: 'questions.cleared', data: qualified('questions.cleared', { requestId, threadId: owner }) })
        return out
      }
      // The thread's secret cards changed there: windows read them again (`secrets.requests.list`, routed). `opened` is
      // announced as a question is; nothing else travels.
      case 'secrets.requests.changed':
        return [{ type, data: { threadId: attachment.qualified, ...(isRecord(data) && data.opened === true ? { opened: true } : {}) } }]
      case 'subagents.updated': {
        const parent = isRecord(data) && typeof data.parentThreadId === 'string' ? data.parentThreadId : owner
        return [{ type, data: qualified(type, { parentThreadId: parent }), threadId: qualifyId(attachment.node, parent) }]
      }
      case 'agents.updated':
      case 'tasks.updated':
      case 'pullRequests.updated':
      case 'actions.updated':
      case 'workspace.updated':
      case 'files.changed':
      case 'thread.title-generation-failed':
        return [{ type, data: qualified(type, isRecord(data) ? { threadId: owner, ...data } : data) }]
      // The whole picture, with the thread's id qualified; one too large to send says only that it changed
      // (`omitted`), and the window reads it again.
      case 'thread.backgroundWork':
        return isRecord(data) ? [{ type, data: qualified(type, { ...data, threadId: owner }) }] : []
      // The thread's row is a row of the merged lists: it is updated there, and windows hear it as `threads.updated`.
      case 'thread.metadata':
        if (isRecord(data) && isRecord(data.thread)) this.options.onMetadata?.(attachment.node, data.thread)
        return []
      default:
        return []
    }
  }

  /** After a new snapshot: the windows are given the whole transcript, queue and questions again. */
  private pushResync(
    attachment: Attachment,
    before?: { questions: string[]; active: boolean }
  ): void {
    const state = attachment.view.read()
    if (!state) return
    const context = this.context(attachment.node)
    const owner = attachment.threadId
    this.push(attachment, {
      type: 'thread.messages',
      // A long thread's older part is still there to load: the window keeps its "Load earlier messages".
      data: qualifyRoutedEvent(
        'thread.messages',
        {
          messages: state.messages,
          replace: true,
          ...(state.earlier !== undefined ? { earlier: state.earlier } : {})
        },
        context
      )
    })
    this.push(attachment, {
      type: 'queue.updated',
      data: qualifyRoutedEvent('queue.updated', { items: state.queue }, context)
    })
    const now = new Set(state.pendingQuestions.map((row) => String(row.requestId)))
    // A prompt the window still shows that has gone away is cleared.
    for (const requestId of before?.questions ?? [])
      if (!now.has(requestId))
        this.push(attachment, {
          type: 'questions.cleared',
          data: qualifyRoutedEvent('questions.cleared', { requestId, threadId: owner }, context)
        })
    for (const row of state.pendingQuestions)
      this.push(attachment, {
        type: 'questions.pending',
        data: qualifyRoutedEvent('questions.pending', { threadId: owner, ...row }, context)
      })
    // And the turn: started, or ended, as the stream now says.
    const active = state.activeTurn.active === true
    if (active && before?.active !== true)
      this.push(attachment, {
        type: 'turn.started',
        data: qualifyRoutedEvent('turn.started', { threadId: owner }, context)
      })
    else if (!active && before?.active === true)
      this.push(attachment, {
        type: 'turn.completed',
        data: qualifyRoutedEvent('turn.completed', { threadId: owner }, context)
      })
    if (state.turnState)
      this.push(attachment, {
        type: 'turn.state',
        data: qualifyRoutedEvent('turn.state', state.turnState, context)
      })
    // The subagent list travels only as notes, which are never replayed: any sent while the stream was away are lost,
    // so windows read the list again.
    this.push(attachment, {
      type: 'subagents.updated',
      data: qualifyRoutedEvent('subagents.updated', { parentThreadId: owner }, context)
    })
    // So does what changed in its folder, and where that is. Not on the first open: a window opening the thread has just
    // read it, and its computer says so once itself, as soon as it watches the folder (`MmsThreadSource`).
    if (attachment.mayHaveMissed)
      this.push(attachment, {
        type: 'files.changed',
        data: qualifyRoutedEvent('files.changed', { threadId: owner, changed: ['folder', 'files', 'git', 'search'] }, context)
      })
  }

  // ------------------------------------------------------------------ snapshots

  /**
   * `thread.snapshot` for a thread of another computer. The transcript, queue and questions come from
   * the view the stream feeds; a routed read adds what the stream does not carry (agents, tasks,
   * terminals, claimed messages, activity). A computer that cannot be reached answers from the copy
   * of the stream kept on disk, marked as such.
   *
   * `lease`: the connection reading it. A window opening a thread holds it first (`focus`); when that attempt to
   * attach failed, this read takes its failure rather than trying again at once.
   */
  async snapshot(node: NodeId, threadId: string, qualified: string, lease?: string): Promise<unknown> {
    const attachment = this.obtain(node, threadId)
    this.touch(attachment)
    let online = true
    let streamed = true
    // Why the computer could not be reached, in its own words (offline, not sharing, needs an update, did not answer).
    let unreached: DomainRpcError | undefined
    const failed = lease !== undefined && attachment.focusFailed?.has(lease) ? { error: attachment.focusFailed.get(lease) } : undefined
    if (failed) attachment.focusFailed!.delete(lease!)
    // A thread read before answers at once from its copy on disk; the live stream replaces it when it arrives.
    if (!failed && attachment.savedCopy && attachment.replica) return this.savedCopyAnswer(attachment, node)
    if (!failed && !attachment.view.ready && (await this.fromSavedCopy(attachment)))
      return this.savedCopyAnswer(attachment, node)
    try {
      if (failed && !attachment.handle && !attachment.attaching) throw failed.error
      await this.attach(attachment)
      await this.waitReady(attachment)
      // The first view is the newest: what the stream replays to catch up is in it, not sent after it. A slow one
      // is answered with what it has; the rest reaches the window in one resync when it is done.
      await this.waitCaughtUp(attachment)
    } catch (error) {
      if (error instanceof DomainRpcError && error.code === 'computer_outdated') {
        // An owner from before the stream API still has the whole read.
        streamed = false
      } else {
        // Whatever windows are given now may be out of date: they are told, and the stream is tried again.
        this.attachFailed(attachment, error)
        if (error instanceof DomainRpcError && !isUnreachedCode(error.code) && error.code !== 'attach_timeout')
          throw error
        if (error instanceof DomainRpcError && isUnreachedCode(error.code)) unreached = error
        online =
          !unreached && !(error instanceof NetError && ['peer_offline', 'route_unreachable'].includes(error.code))
        if (!attachment.view.ready) await this.fromReplica(attachment)
      }
    }
    if (!attachment.view.ready || !streamed) {
      if (!online) throw unreached ?? computerOffline(this.options.computer(node))
      return this.wholeRead(attachment, node, threadId)
    }
    let extras: Json = {}
    // Agents and tasks the stream brings from here on are newer than the owner's answer, which may have been read first.
    const asked = this.registryClock
    if (online) {
      try {
        // Asked once the stream has caught up, so it is never older than what the stream already said.
        const read = await this.options.client.call(node, 'thread.snapshot', { threadId, transcript: false })
        if (isRecord(read)) extras = read
      } catch (error) {
        if (error instanceof DomainRpcError && error.code === 'computer_outdated')
          // This owner's snapshot has no way to leave the transcript out: it is read whole.
          return this.wholeRead(attachment, node, threadId)
        if (!(error instanceof DomainRpcError && isUnreachedCode(error.code))) throw error
        online = false
      }
      if (online) this.checkFed(attachment, extras.streamHead)
    }
    // Read after the extras, so the transcript and the queue are never older than what the extras say.
    const state = attachment.view.read()!
    // Read while the stream catches up again (a new snapshot arrived meanwhile): the window is given the rest after.
    if (attachment.catching) attachment.catching.owed ??= this.told(attachment)
    // The view is the newer of the two for what the stream carries: a turn it saw end (or start) after the owner
    // answered decides whether the thread is processing, and a turn running clears a connection that had failed.
    // Other states (waiting, awaiting input...) are the owner's to say.
    const active = state.activeTurn.active === true
    const activity =
      extras.activity === undefined || extras.activity === 'processing' || extras.activity === 'idle'
        ? active
          ? 'processing'
          : 'idle'
        : extras.activity
    const queued = new Set(state.queue.map((row) => String(row.id)))
    // An item the stream still queues is not also claimed: the stream is the newer of the two.
    const claimed = (Array.isArray(extras.claimed) ? (extras.claimed as Json[]) : []).filter(
      (row) => !queued.has(String(row.id))
    )
    const body: Json = {
      thread: state.thread,
      messages: state.messages,
      ...(state.earlier !== undefined ? { earlier: state.earlier } : {}),
      queue: state.queue,
      claimed,
      agents: this.newerRegistry(attachment, 'agents', asked) ?? extras.agents ?? [],
      tasks: this.newerRegistry(attachment, 'tasks', asked) ?? extras.tasks ?? [],
      ptys: extras.ptys ?? [],
      activity,
      pendingQuestions: state.pendingQuestions,
      activeTurn: state.activeTurn,
      connectionFailed: state.connectionFailed || (extras.connectionFailed === true && !active),
      turnState: state.turnState ?? extras.turnState,
      turnSnapshot: extras.turnSnapshot,
      // Events with a higher number than this are not in the snapshot; the ones up to it are.
      revision: attachment.revision || this.sequence()
    }
    const result = qualifyRoutedResult('thread.snapshot', body, this.context(node)) as Json
    // A window that reads the thread is told whether what it shows may be out of date, a current copy too: it may hold
    // a cached one from before this daemon started, or have missed the event that cleared it.
    this.tellFreshness(attachment, attachment.stale === true || (online && !!attachment.handle && !attachment.replica))
    return {
      ...result,
      ...(online && !attachment.replica ? {} : { offline: { node, name: this.options.computer(node).name } })
    }
  }

  /** The agents or tasks the stream brought after `asked`, which an answer read before them must not replace. */
  private newerRegistry(attachment: Attachment, kind: 'agents' | 'tasks', asked: number): unknown[] | undefined {
    const seen = attachment.registry?.get(kind)
    return seen && seen.at > asked ? seen.list : undefined
  }

  /**
   * Whether the stream is still fed, from where its computer said it was (`streamHead`) as it answered the snapshot:
   * a computer that says where its streams are but names none for this one, or another stream, no longer feeds this
   * one; a stream behind where it was said to be must reach it within `BEHIND_MS`. Otherwise the view is current.
   */
  private checkFed(attachment: Attachment, head: unknown): void {
    const held = attachment.handle
    if (!held || attachment.replica || attachment.catching) return
    const said =
      isRecord(head) && typeof head.stream === 'string' && Number.isSafeInteger(head.epoch) && Number.isSafeInteger(head.seq)
        ? { stream: head.stream, epoch: head.epoch as number, seq: head.seq as number }
        : undefined
    if (said) this.headsSeen.add(attachment.node)
    if (!said) {
      if (this.headsSeen.has(attachment.node)) this.reattach(attachment)
      return
    }
    if (said.stream !== held.descriptor.id) return this.reattach(attachment)
    const behind = (): boolean => {
      const at = attachment.position
      return !at || at.epoch < said.epoch || (at.epoch === said.epoch && at.seq < said.seq)
    }
    if (!behind()) return this.confirm(attachment)
    if (attachment.behind) return
    attachment.behind = setTimeout(() => {
      attachment.behind = undefined
      if (attachment.handle === held && behind()) this.reattach(attachment)
    }, BEHIND_MS)
    attachment.behind.unref?.()
  }

  /** The whole snapshot, read from the owner, for when the stream cannot give the transcript. */
  private async wholeRead(attachment: Attachment, node: NodeId, threadId: string): Promise<unknown> {
    const whole = await this.options.client.call(node, 'thread.snapshot', { threadId })
    // The windows now hold this, not the stream's view: when the stream's snapshot arrives it corrects them.
    if (!attachment.view.ready && isRecord(whole)) {
      const pending = Array.isArray(whole.pendingQuestions) ? (whole.pendingQuestions as Json[]) : []
      attachment.served = {
        questions: pending.map((row) => String(row.requestId)),
        active: isRecord(whole.activeTurn) && whole.activeTurn.active === true
      }
    }
    return {
      ...(qualifyRoutedResult('thread.snapshot', whole, this.context(node)) as Json),
      revision: this.sequence()
    }
  }

  private async waitCaughtUp(attachment: Attachment): Promise<void> {
    const done = attachment.catching?.done
    if (!done) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([done, new Promise<void>((resolve) => (timer = setTimeout(resolve, CATCH_UP_MS)))])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async waitReady(attachment: Attachment): Promise<void> {
    if (attachment.view.ready) return
    const busy = (): unknown =>
      translateNetError(new NetError('rate_limited'), this.options.computer(attachment.node), 'thread.snapshot')
    if (attachment.busy) throw busy()
    let timer: ReturnType<typeof setTimeout> | undefined
    let wake: (() => void) | undefined
    try {
      await Promise.race([
        attachment.ready,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new DomainRpcError('attach_timeout', 'The thread did not arrive in time.')),
            READY_MS
          )
          // The computer had no place for the stream: busy now, not after READY_MS.
          wake = () => reject(busy())
          attachment.readyWaiters.add(wake)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
      if (wake) attachment.readyWaiters.delete(wake)
    }
  }

  /**
   * Shows the copy of the stream on disk, when there is one and it may be shown, while the live stream is attached in
   * the background. A thread the merged lists do not show as shared, or show archived or with an expiry, is never
   * shown from it, and its copy is dropped. True when the view now holds the copy.
   */
  private async fromSavedCopy(attachment: Attachment): Promise<boolean> {
    const row = this.options.listed?.(attachment.qualified)
    if (!row) return false
    if (!savedCopyAllowed(row)) {
      this.dropSavedCopy(attachment)
      return false
    }
    // A computer that cannot be reached is answered the way it always was: the copy, marked offline (`snapshot`).
    if (this.options.reachable?.(attachment.node) === false) return false
    await this.fromReplica(attachment, (thread) => savedCopyAllowed(thread))
    if (!attachment.replica || !attachment.view.ready) return false
    attachment.savedCopy = true
    // Read live from here: the stream's first snapshot replaces the copy in the windows (`onUpdate`).
    this.attach(attachment).catch((error: unknown) => this.attachFailed(attachment, error))
    return true
  }

  /** Drops the copy of a thread's stream kept on disk, unless the thread is attached now. */
  private dropSavedCopy(attachment: Attachment): void {
    if (attachment.handle || attachment.attaching || attachment.view.ready) return
    const options = { open: () => Promise.reject(new NetError('peer_offline')) }
    void this.options.hub.dropCopy?.({ nodeId: attachment.node, entityId: attachment.threadId }, options).catch(() => undefined)
  }

  /** The snapshot a window is given from the copy on disk, before the live thread has arrived. */
  private savedCopyAnswer(attachment: Attachment, node: NodeId): unknown {
    const state = attachment.view.read()!
    const active = state.activeTurn.active === true
    const body: Json = {
      thread: state.thread,
      messages: state.messages,
      ...(state.earlier !== undefined ? { earlier: state.earlier } : {}),
      queue: state.queue,
      claimed: [],
      agents: [],
      tasks: [],
      ptys: [],
      activity: active ? 'processing' : 'idle',
      pendingQuestions: state.pendingQuestions,
      activeTurn: state.activeTurn,
      connectionFailed: state.connectionFailed,
      turnState: state.turnState,
      revision: this.sequence()
    }
    this.tellFreshness(attachment, true)
    return { ...(qualifyRoutedResult('thread.snapshot', body, this.context(node)) as Json), savedCopy: true }
  }

  /** The thread as the copy of its stream on disk last had it, for a computer that is offline. */
  private async fromReplica(attachment: Attachment, allowed?: (thread: Json) => boolean): Promise<void> {
    const ref = { nodeId: attachment.node, entityId: attachment.threadId }
    const view = new RemoteThreadView()
    let found = false
    const options = { open: () => Promise.reject(new NetError('peer_offline')) }
    try {
      found = await this.options.hub.replay(ref, options, (update) => {
        if (update.kind === 'snapshot') view.install(update.value)
        else view.apply(update.type, update.data)
      })
    } catch {
      found = false
    }
    // The live stream may have delivered its snapshot while the copy was read: the newer one stays.
    if (!found || !view.ready || attachment.view.ready) return
    if (allowed && !allowed(view.read()!.thread as Json)) return
    attachment.view = view
    attachment.replica = true
    attachment.stale = true
    const read = view.read()!
    attachment.served = {
      questions: read.pendingQuestions.map((row) => String(row.requestId)),
      active: read.activeTurn.active === true
    }
    attachment.markReady()
  }

  // ------------------------------------------------------------------ the channel stream

  /** The stream this computer reads for the progress of the Git actions it starts on `node`. */
  channel(node: NodeId): Promise<void> {
    let held = this.channels.get(node)
    if (!held) {
      const { hub, client } = this.options
      held = (async () => {
        const handle = await hub.attach(
          { nodeId: node, entityId: CHANNEL_ENTITY },
          (update) => {
            if (update.kind === 'event' && update.type === 'git.operation')
              this.options.onGit(node, update.data)
          },
          () => {
            this.channels.delete(node)
            this.channelHandles.delete(node)
          },
          {
            // Git progress has rooms of its own, so threads in view never crowd it out (nor it them).
            room: 'channel',
            open: async () => {
              const opened = await client.openStream(node, { kind: 'channel' })
              return { descriptor: opened.descriptor as StreamDescriptor, head: opened.head }
            }
          }
        )
        this.channelHandles.set(node, handle)
      })()
      this.channels.set(node, held)
      held.catch(() => this.channels.delete(node))
    }
    return held
  }

  close(): void {
    this.closed = true
    for (const attachment of [...this.threads.values()]) this.drop(attachment)
    for (const handle of this.channelHandles.values()) handle.close()
    this.channelHandles.clear()
    this.channels.clear()
    this.leases.clear()
  }
}

/** Whether a thread (its row, or the thread its copy holds) may be shown from a copy kept on disk. */
function savedCopyAllowed(thread: Json): boolean {
  return (
    thread.localOnly !== true &&
    thread.incognito !== true &&
    thread.notShared !== true &&
    !thread.archivedAt &&
    thread.archived !== true &&
    !thread.expiresAt
  )
}

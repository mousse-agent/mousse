import { readStarter, type Starter } from '../../../shared/accessByPerson'
import type { RpcId, NodeId, UserId } from '../../../shared/net'
import { NetError } from '../../../shared/net'
import { isEngineCaller, type Clock, type RpcContext, type RpcDispatcher, type RpcMethod } from '../../net/contracts'
import {
  BRIDGE_REMOTE_METHODS,
  remoteLedgerMatch,
  type BridgeOrdinaryMethod,
  type BridgeRemoteMethod
} from './capabilities'
import { REMOTE_ATTACHMENT_MAX_CHARS, validateRemoteParams } from './dto'
import { REMOTE_MESSAGE_IMAGES_MAX_DATA_CHARS } from '../../../shared/imageLimits'
import { canonicalJson } from '../../net/sync/codec'
import { ReplyPages } from '../routed/pages'
import type { RoutedPaged } from '../../../shared/bridge/routed'
import type { Person } from '../../../shared/accessByPerson'
import { REFUSAL_WORDS } from '../../../shared/people'
import { isReadCall } from '../../access/reachable'
import { readerAnswer } from '../../access/readerAnswers'
import { ReaderView, type ReaderServices } from '../../access/readerView'

/** A chat mode a remote node may pick: built-in, or one skill. */
export type RemoteChatMode = string | { type: 'skill'; skillId: string }
export interface RemoteImage {
  name: string
  mimeType: string
  /** Base64 without a `data:` prefix. */
  data: string
}
/** What a remote send or queued message carries besides its text. */
export interface RemoteChatExtras {
  mode?: RemoteChatMode
  images?: RemoteImage[]
  spoken?: true
}

function isQueuedSend(result: unknown): boolean {
  return (result as { status?: unknown } | null)?.status === 'queued'
}

export interface RemoteBackendPort {
  /** `queue.enqueue` params carry resolved `images` instead of staged `attachments`. */
  execute(method: BridgeOrdinaryMethod, params: Record<string, unknown>, caller?: { node: NodeId }): Promise<unknown>
  /** `reader`: the device asking; a thread a bot started names the bot only if that device reaches it. */
  snapshot(threadId: string, options?: { reader?: string }): unknown
  /** Reads a thread kept in thread.db off the event loop, so the snapshot that follows finds it in memory. */
  warm?(threadId: string): Promise<void>
  /** A page of the messages before the cursor `before`, images included; `earlier` names what is older still. */
  messagesBefore?(threadId: string, before: string, limit: number): Promise<unknown>
  /**
   * Binds the signal to this turn and returns after it settles, or after saving the message in the queue.
   * `onAccepted` runs once the input is stored in the transcript or queue. `verifiedOwner` means the caller
   * is this profile's user in the owner's signed roster, so the run holds `person`.
   */
  run(
    threadId: string,
    content: string,
    control: { signal: AbortSignal; onAccepted(): void; caller?: NodeId; verifiedOwner?: boolean },
    extras?: RemoteChatExtras
  ): Promise<unknown>
  /** A device may need Reach to add input to a running turn. */
  steerRefusal?(threadId: string, caller: NodeId): string | undefined
  /**
   * A device's steer of its own running remote turn: a queued steer of the thread's run, which the turn's delivery takes
   * (or the next turn, once the turn reads nothing more). False when it could be neither.
   */
  steer?(threadId: string, text: string, options: { caller: NodeId; spoken?: true }): boolean
  /**
   * A device's Stop, as a person's Stop in the window: the thread and every subagent below it, whoever runs its turn (the
   * run's own signal ends only the turn it carries). With `runId`, the run the device saw: a run that has ended or been
   * replaced is left, and so is what started since (`{ ok: false }`).
   */
  stop?(threadId: string, caller: Starter, options?: { runId?: string; key?: string }): Promise<unknown>
  /** Whether the thread has a turn that is not a remote run (the desktop's, the CLI's, a channel's, a schedule's), running or paused. */
  isActive?(threadId: string): boolean
}

/** Messages in a phone's page of older messages when it does not say. */
const MESSAGES_PAGE_DEFAULT = 100
/** A reply larger than this goes out in pages (`reply.page`): one RPC reply carries 63 KiB. */
const REPLY_INLINE_BYTES = 60 * 1024

const readOnly = (): NetError => new NetError('forbidden', REFUSAL_WORDS.read_only, { details: { reason: 'read_only' } })

/** How long a staged image waits for the send that uses it. */
export const STAGED_UPLOAD_TTL_MS = 10 * 60 * 1000
/**
 * An expected refusal, answered as `{ ok: false, error }` (or a run's `error`) instead of a thrown
 * error: a mutating handler that throws reports an uncertain outcome, which hides the reason.
 */
class RemoteInputError extends Error {}
/** The session starts a request's deadline slightly before the dispatcher computes `deadlineAt`. */
const DEADLINE_SKEW_MS = 1000
const STAGED_UPLOADS_PER_CALLER = 32
const STAGED_UPLOADS_TOTAL = 128
/** Base64 characters held for one caller, and for everyone, before more images are refused. */
const STAGED_CHARS_PER_CALLER = 24 * 1024 * 1024
const STAGED_CHARS_TOTAL = 48 * 1024 * 1024
/**
 * Base64 characters in one message's images (`shared/imageLimits.ts`). The message is shown to every
 * remote reader, whose events and snapshots are bounded (25 and 32 MiB), so a larger batch would make
 * the thread unreadable from a phone.
 */
export const REMOTE_MESSAGE_IMAGES_MAX_CHARS = REMOTE_MESSAGE_IMAGES_MAX_DATA_CHARS
interface StagedUpload {
  user: UserId
  name: string
  mimeType: string
  chunks: Array<string | undefined>
  received: number
  chars: number
  updatedAt: number
  /** Set while a send or enqueue that uses this image is running; a refusal releases it. */
  claimed: boolean
}
interface ResolvedExtras {
  extras: RemoteChatExtras
  /** Upload keys to delete once the backend accepts the message. */
  keys: string[]
}
interface OwnedRun {
  threadId: string
  caller: NodeId
  user: UserId
  abort: AbortController
}
/** How many ended remote runs are remembered, so a late Stop naming one never ends later work (oldest go first). */
const ENDED_RUNS_KEPT = 512
export class RemoteApi {
  private runs = new Map<RpcId, OwnedRun>()
  /** Remote runs that have ended, by their send's id: the thread each ran on. Memory only. */
  private ended = new Map<RpcId, string>()
  /** Images staged chunk by chunk, keyed by caller node and upload id; memory only. */
  private uploads = new Map<string, StagedUpload>()
  private sweepTimer: { cancel(): void } | undefined
  /** Replies too large for one RPC reply, held in memory for a minute while their caller fetches the pages. */
  private readonly pages: ReplyPages
  constructor(
    private readonly backend: RemoteBackendPort,
    private readonly clock: Clock,
    /** Whose each device is: somebody who may only read is answered from `ReaderView`. */
    private readonly access?: { services: ReaderServices; people: { personOf(node: NodeId): Person } }
  ) {
    this.pages = new ReplyPages(clock)
  }
  register(dispatcher: RpcDispatcher): void {
    for (const method of this.methods()) dispatcher.register(method)
  }
  methods(): Array<RpcMethod & { validate(params: unknown): unknown }> {
    return (Object.keys(BRIDGE_REMOTE_METHODS) as BridgeRemoteMethod[]).map((method) => ({
      method,
      ...BRIDGE_REMOTE_METHODS[method],
      ...(method === 'orchestrator.send' ? { finishesOnCancel: isQueuedSend } : {}),
      ...(remoteLedgerMatch(method) ? { ledgerMatch: remoteLedgerMatch(method) } : {}),
      validate: (params) => {
        validateRemoteParams(method, params)
        return params
      },
      // A read is never kept as an artifact: a long one goes out in pages.
      handle: async (params, context) => {
        const result = await this.handle(method, params, context)
        return BRIDGE_REMOTE_METHODS[method].mutating || method === 'reply.page' ? result : this.fitted(result, context)
      }
    }))
  }
  private async handle(
    method: BridgeRemoteMethod,
    params: unknown,
    context: RpcContext
  ): Promise<unknown> {
    validateRemoteParams(method, params)
    if (context.signal.aborted) throw new NetError('cancelled')
    if (context.deadlineAt <= this.clock.now()) throw new NetError('deadline_exceeded')
    const level = () => this.access?.people.personOf(context.caller.node).level ?? 'full'
    if (level() !== 'full' && method !== 'reply.page') return this.answerReader(method, params, context)
    const result = await this.answer(method, params, context)
    // A read the device was still allowed when it asked is not answered once its person has less.
    if (level() !== 'full' && !BRIDGE_REMOTE_METHODS[method].mutating && method !== 'reply.page') throw readOnly()
    return result
  }
  /** The same calls from somebody who may only read, each written out for a reader. */
  private answerReader(method: BridgeRemoteMethod, params: Record<string, unknown>, context: RpcContext): Promise<unknown> {
    const { services, people } = this.access!
    if (!isReadCall(method)) throw readOnly()
    return readerAnswer(new ReaderView(services, () => people.personOf(context.caller.node)), method, params)
  }
  /** What the caller may read changed: a reply held for it is asked for again. */
  dropPages(node: NodeId): void {
    this.pages.dropCaller(node)
  }
  private async answer(method: BridgeRemoteMethod, params: Record<string, unknown>, context: RpcContext): Promise<unknown> {
    if (method === 'thread.snapshot') {
      await this.backend.warm?.(params.threadId as string)
      return this.backend.snapshot(params.threadId as string, { reader: context.caller.node })
    }
    if (method === 'thread.messages') {
      if (!this.backend.messagesBefore) throw new NetError('forbidden')
      return this.backend.messagesBefore(
        params.threadId as string,
        params.before as string,
        (params.limit as number | undefined) ?? MESSAGES_PAGE_DEFAULT
      )
    }
    if (method === 'reply.page') {
      const page = this.pages.page(context.caller.node, params.id as string, params.index as number)
      if (!page) throw new NetError('snapshot_required', 'That reply is no longer held. Ask for it again.')
      return page
    }
    if (method === 'attachments.stage') {
      try {
        return this.stage(params, context)
      } catch (error) {
        if (error instanceof RemoteInputError) return { ok: false, error: error.message }
        throw error
      }
    }
    if (method === 'queue.enqueue') {
      const { attachments: _staged, ...rest } = params
      let resolved: ResolvedExtras
      try {
        resolved = this.extras(params, context)
      } catch (error) {
        if (error instanceof RemoteInputError) return { ok: false, error: error.message }
        throw error
      }
      let result: unknown
      try {
        result = await this.backend.execute(method, {
          ...rest,
          ...(resolved.extras.images ? { images: resolved.extras.images } : {})
        }, { node: context.caller.node })
      } catch (error) {
        this.release(resolved.keys)
        throw error
      }
      this.settle(resolved.keys, (result as { ok?: unknown } | undefined)?.ok !== false)
      return result
    }
    if (method === 'orchestrator.answerQuestions' && params.attachments) {
      // An answer's images, staged like a message's, go to the owner as images by question.
      const { attachments: byQuestion, ...rest } = params
      const groups = Object.entries(byQuestion as Record<string, string[]>)
      let resolved: ResolvedExtras
      try {
        resolved = this.extras({ attachments: groups.flatMap(([, ids]) => ids) }, context)
      } catch (error) {
        if (error instanceof RemoteInputError) return { ok: false, error: error.message }
        throw error
      }
      const images = resolved.extras.images ?? []
      const attachments = Object.create(null) as Record<string, RemoteImage[]>
      let at = 0
      for (const [questionId, ids] of groups) {
        attachments[questionId] = images.slice(at, at + ids.length)
        at += ids.length
      }
      let result: unknown
      try {
        result = await this.backend.execute(method, { ...rest, attachments })
      } catch (error) {
        this.release(resolved.keys)
        throw error
      }
      this.settle(resolved.keys, (result as { ok?: unknown } | undefined)?.ok !== false)
      return result
    }
    if (method === 'orchestrator.send') {
      const threadId = params.threadId as string
      if (this.runs.size >= 64) throw new NetError('rate_limited', 'Remote run capacity is full.')
      if ([...this.runs.values()].some((run) => run.threadId === threadId))
        throw new NetError('rate_limited', 'This thread already has a remote-owned run.')
      const abort = new AbortController(),
        run: OwnedRun = {
          threadId,
          caller: context.caller.node,
          user: context.caller.user,
          abort
        }
      let resolved: ResolvedExtras
      try {
        resolved = this.extras(params, context)
      } catch (error) {
        if (error instanceof RemoteInputError)
          return { text: '', silent: false, error: error.message }
        throw error
      }
      let accepted = false
      this.runs.set(context.id, run)
      // The sender's deadline covers delivery and acceptance only. The session ends a request's signal
      // when that deadline passes, and once the turn has started that is not a reason to end it: a turn
      // runs as long as a local one would. Stop, a cancel and a closed link still end it.
      const stop = (): void => {
        if (accepted && this.clock.now() >= context.deadlineAt - DEADLINE_SKEW_MS) return
        abort.abort()
      }
      context.signal.addEventListener('abort', stop, { once: true })
      const timer = this.clock.setTimeout(stop, Math.max(0, context.deadlineAt - this.clock.now()))
      try {
        const result = await this.backend.run(
          threadId,
          params.content as string,
          {
            signal: abort.signal,
            caller: context.caller.node,
            // Only a v1 caller reaches this method, and the dispatcher admits a v1 caller only once its delegation is
            // verified as the same user in the owner's signed roster (`RpcDispatcher.authorize`). An engine pairing
            // cannot call it (`REACHABLE`); if one ever did, it would not count as the person.
            verifiedOwner: !isEngineCaller(context.caller),
            onAccepted: () => {
              accepted = true
              timer.cancel()
            }
          },
          resolved.extras
        )
        if (abort.signal.aborted && !(accepted && isQueuedSend(result))) throw new NetError('cancelled')
        return result
      } finally {
        this.settle(resolved.keys, accepted)
        timer.cancel()
        context.signal.removeEventListener('abort', stop)
        this.runs.delete(context.id)
        this.ended.set(context.id, threadId)
        if (this.ended.size > ENDED_RUNS_KEPT) this.ended.delete(this.ended.keys().next().value!)
      }
    }
    if (method === 'orchestrator.abort') {
      const threadId = params.threadId as string
      const run = this.runs.get(params.run as RpcId)
      // A run id names one run of one thread.
      if (run && run.threadId !== threadId) throw new NetError('forbidden')
      // A paired device's Stop is the window's Stop (`stopThread`): it ends the thread's turn whoever runs it (this
      // device, another one, the desktop user, a CLI, channel or schedule), and every subagent and other work below it,
      // an idle parent's too. The device still needs the chat capability, and the thread must be this profile's
      // (`backend.stop`).
      const own = run !== undefined && run.caller === context.caller.node && run.user === context.caller.user
      // A late Stop of a remote run that has ended (sent before it ended, or again after) leaves a turn started since; with
      // none running it still stops what the thread left going (an idle parent's subagents).
      if (!run && this.ended.get(params.run as RpcId) === threadId && this.backend.isActive?.(threadId)) return { ok: false }
      // The run the device saw, when it says (`activeTurn.runId`): that run alone, never one started since it looked.
      const seen = !own && typeof params.runId === 'string' ? { runId: params.runId, key: context.id } : undefined
      const stopping = this.backend.stop?.(threadId, readStarter(context.caller.node), seen)
      // The caller's own remote turn ends with its signal, once the Stop has reached it and holds what waits in the queue.
      if (own) run.abort.abort()
      const stopped = (await stopping) as { ok?: boolean } | undefined
      return { ok: own || stopped?.ok === true }
    }
    if (method === 'orchestrator.steer') {
      const run = this.runs.get(params.run as RpcId)
      if (!run) return { ok: false }
      // Input reaches only the caller's own remote run.
      if (
        run.threadId !== params.threadId ||
        run.caller !== context.caller.node ||
        run.user !== context.caller.user
      )
        throw new NetError('forbidden')
      if (run.abort.signal.aborted) return { ok: false }
      const refusal = this.backend.steerRefusal?.(run.threadId, context.caller.node)
      if (refusal) return { ok: false, error: refusal }
      const text = params.text as string
      if (Buffer.byteLength(text) > 128 * 1024) throw new NetError('rate_limited')
      return { ok: this.backend.steer?.(run.threadId, text, { caller: context.caller.node, ...(params.spoken === true ? { spoken: true as const } : {}) }) === true }
    }
    // A thread remembers the device that created it, so every device can list it; and a thread a bot started names the
    // bot only to a device that reaches it, so every result knows who asks.
    return this.backend.execute(method, params, { node: context.caller.node })
  }
  /**
   * A reply as it is, or, when it is larger than one RPC reply, where to fetch it in pages: `{ paged }`, with its size,
   * page count and hash. The pages are held for this caller for a minute, in memory only.
   */
  private fitted(reply: unknown, context: RpcContext): unknown | { paged: RoutedPaged } {
    let bytes: number
    try {
      bytes = canonicalJson(reply).byteLength
    } catch (error) {
      if (!(error instanceof NetError) || error.code !== 'too_large') throw error
      bytes = Number.POSITIVE_INFINITY
    }
    return bytes <= REPLY_INLINE_BYTES ? reply : { paged: this.pages.hold(context.caller.node, reply) }
  }
  close(): void {
    for (const run of this.runs.values()) run.abort.abort()
    this.uploads.clear()
    this.sweepTimer?.cancel()
    this.sweepTimer = undefined
  }
  /** Stores one chunk of an image; a repeated chunk (a retried request) is accepted once. */
  private stage(params: Record<string, unknown>, context: RpcContext): unknown {
    this.sweep()
    const key = context.caller.node + ':' + (params.upload as string),
      total = params.total as number,
      index = params.index as number,
      data = params.data as string
    let upload = this.uploads.get(key)
    if (upload && upload.user !== context.caller.user) throw new NetError('forbidden')
    if (
      upload &&
      (upload.chunks.length !== total ||
        upload.name !== params.name ||
        upload.mimeType !== params.mimeType)
    )
      throw new RemoteInputError('The image changed while it was uploading.')
    if (!upload) {
      const mine = [...this.uploads.keys()].filter((entry) =>
        entry.startsWith(context.caller.node + ':')
      ).length
      if (mine >= STAGED_UPLOADS_PER_CALLER || this.uploads.size >= STAGED_UPLOADS_TOTAL)
        throw new RemoteInputError('Too many images are waiting to be sent.')
      upload = {
        user: context.caller.user,
        name: params.name as string,
        mimeType: params.mimeType as string,
        chunks: new Array<string | undefined>(total).fill(undefined),
        received: 0,
        chars: 0,
        updatedAt: this.clock.now(),
        claimed: false
      }
      this.uploads.set(key, upload)
      this.scheduleSweep()
    }
    const existing = upload.chunks[index]
    if (existing === undefined) {
      if (upload.chars + data.length > REMOTE_ATTACHMENT_MAX_CHARS) {
        this.uploads.delete(key)
        throw new RemoteInputError('The image is too large.')
      }
      if (
        this.stagedChars(context.caller.node + ':') + data.length > STAGED_CHARS_PER_CALLER ||
        this.stagedChars('') + data.length > STAGED_CHARS_TOTAL
      ) {
        this.uploads.delete(key)
        throw new RemoteInputError('Too many images are waiting to be sent.')
      }
      upload.chunks[index] = data
      upload.received++
      upload.chars += data.length
    } else if (existing !== data)
      throw new RemoteInputError('The image changed while it was uploading.')
    upload.updatedAt = this.clock.now()
    return { ok: true, received: upload.received, total }
  }
  /** Resolves a request's mode and staged images; the images stay claimed until settled. */
  private extras(params: Record<string, unknown>, context: RpcContext): ResolvedExtras {
    const extras: RemoteChatExtras = {}
    if (params.mode !== undefined) extras.mode = params.mode as RemoteChatMode
    if (params.spoken === true) extras.spoken = true
    const ids = params.attachments as string[] | undefined
    if (!ids) return { extras, keys: [] }
    this.sweep()
    const keys = ids.map((id) => context.caller.node + ':' + id),
      images: RemoteImage[] = []
    let total = 0
    for (const key of keys) {
      const upload = this.uploads.get(key)
      if (
        !upload ||
        upload.claimed ||
        upload.user !== context.caller.user ||
        upload.received !== upload.chunks.length
      )
        throw new RemoteInputError('An attached image did not finish uploading. Attach it again.')
      total += upload.chars
      if (total > REMOTE_MESSAGE_IMAGES_MAX_CHARS)
        throw new RemoteInputError('These images are too large to send together. Send fewer.')
      const data = upload.chunks.join('')
      if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data))
        throw new RemoteInputError('An attached image could not be read. Attach it again.')
      images.push({ name: upload.name, mimeType: upload.mimeType, data })
    }
    for (const key of keys) this.uploads.get(key)!.claimed = true
    if (images.length) extras.images = images
    return { extras, keys }
  }
  /** Single use on success; a refused message gives its images back so the phone can retry. */
  private settle(keys: string[], accepted: boolean): void {
    if (accepted) for (const key of keys) this.uploads.delete(key)
    else this.release(keys)
  }
  private release(keys: string[]): void {
    for (const key of keys) {
      const upload = this.uploads.get(key)
      if (upload) {
        upload.claimed = false
        upload.updatedAt = this.clock.now()
      }
    }
    this.scheduleSweep()
  }
  private stagedChars(prefix: string): number {
    let chars = 0
    for (const [key, upload] of this.uploads) if (key.startsWith(prefix)) chars += upload.chars
    return chars
  }
  private sweep(): void {
    const now = this.clock.now()
    for (const [key, upload] of this.uploads)
      if (!upload.claimed && now - upload.updatedAt > STAGED_UPLOAD_TTL_MS) this.uploads.delete(key)
  }
  /** One owned timer expires abandoned uploads without waiting for another request. */
  private scheduleSweep(): void {
    if (this.sweepTimer) return
    // A claimed upload belongs to a running send; release() arms the timer again when it ends.
    const idle = [...this.uploads.values()].filter((upload) => !upload.claimed)
    if (idle.length === 0) return
    const oldest = Math.min(...idle.map((upload) => upload.updatedAt))
    const delay = Math.max(0, oldest + STAGED_UPLOAD_TTL_MS + 1 - this.clock.now())
    this.sweepTimer = this.clock.setTimeout(() => {
      this.sweepTimer = undefined
      this.sweep()
      this.scheduleSweep()
    }, delay)
  }
}

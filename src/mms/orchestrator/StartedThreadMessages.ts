import type { WaitingMessage } from '../../shared/bridge/liveLists'
import { ROUTED_AGENT_BODY_MAX, ROUTED_PARENT_MESSAGE_METHOD, ROUTED_SETTLE_PARENT_MESSAGE_METHOD } from '../../shared/bridge/routed'
import { qualifyRoutedResult } from '../../shared/bridge/routedIds'
import { qualifyId } from '../../shared/threadRef'
import type { RemoteComputersPort } from '../protocol/remoteComputersPort'
import { chainIdOf } from '../run/AgentChains'
import { noteInboxId, postNote } from '../run/mcp/appTools/threadNotes'
import type { ParentMessageOutcome } from '../run/ParentMessages'
import type { RunEngine } from '../run/RunEngine'
import type { AgentNotePayload } from '../run/types'

/**
 * The messages threads on other computers keep for the threads here that started them (`run/ParentMessages.ts`,
 * docs/plans/access-by-person.md "Asking the thread that started you"). A computer's live lists name them; this reads
 * each, puts it into the inbox of the thread that started the asking one, and only then says so there. Which thread that
 * is comes from this computer's own records, never from the message, so a computer that names another gets nothing.
 */

export interface StartedThreadMessagesDeps {
  engine: Pick<RunEngine, 'store' | 'inbox' | 'getActiveRun' | 'chains' | 'remoteLaunches' | 'remoteSubagents' | 'delegations'>
  port(): RemoteComputersPort | undefined
  /** Whether a thread here still takes messages: not deleted, expired, archived or a bot's own. */
  takes(threadId: string): boolean
  titleOf(threadId: string): string | undefined
  /** A note is in the thread's inbox now: an idle thread wakes for it. */
  arrived(threadId: string): void
  /** The message waits for a person's Continue or Stop, on the thread its chain started in. */
  held(rootThreadId: string): void
  /** The first and the longest wait before what failed is tried again. */
  retryMs?: { first: number; most: number }
}

/** The thread here that started the asking one, by this computer's record of the run that did. */
interface Starting {
  threadId: string
  runId: string
  sender: Pick<AgentNotePayload, 'senderThreadId' | 'senderTitle' | 'senderAccess' | 'from'>
}

const ID_MAX = 256
const isId = (value: unknown): value is string => typeof value === 'string' && value !== '' && value.length <= ID_MAX

export class StartedThreadMessages {
  /** What each computer says waits, until it is dealt with. */
  private readonly waiting = new Map<string, WaitingMessage[]>()
  private readonly working = new Set<string>()
  private readonly retries = new Map<string, { timer?: ReturnType<typeof setTimeout>; wait: number }>()
  private readonly closed = new AbortController()

  constructor(private readonly deps: StartedThreadMessagesDeps) {}

  /** What waits on `node` now, as its live lists say: the whole of it, each time. */
  hear(node: string, messages: readonly WaitingMessage[]): void {
    if (this.closed.signal.aborted) return
    this.forgetRetry(node)
    const named = (Array.isArray(messages) ? messages : []).filter((message) => isId(message?.threadId) && isId(message.messageId))
    this.waiting.set(node, named)
    void this.work(node)
  }

  close(): void {
    this.closed.abort()
    for (const node of [...this.retries.keys()]) this.forgetRetry(node)
    this.waiting.clear()
  }

  /** Deals with what waits on `node`, one after the other. What fails stays and is tried again. */
  private async work(node: string): Promise<void> {
    if (this.working.has(node)) return
    this.working.add(node)
    const failed = new Set<string>()
    try {
      for (;;) {
        const next = this.waiting.get(node)?.find((message) => !failed.has(message.messageId))
        if (!next || this.closed.signal.aborted) break
        try {
          await this.take(node, next)
          this.done(node, next)
        } catch (error) {
          // The asking thread is gone: so is its message.
          if ((error as { code?: unknown } | null)?.code !== 'thread_not_found') failed.add(next.messageId)
          else this.done(node, next)
        }
      }
    } finally {
      this.working.delete(node)
    }
    if (failed.size) this.retry(node)
    else this.forgetRetry(node)
  }

  private done(node: string, { messageId }: WaitingMessage): void {
    this.waiting.set(node, (this.waiting.get(node) ?? []).filter((message) => message.messageId !== messageId))
  }

  private async take(node: string, { threadId, messageId }: WaitingMessage): Promise<void> {
    const starting = this.starting(node, threadId)
    // No thread here started it: it is told nothing.
    if (!starting) return
    const { engine } = this.deps
    const key = `parent_message:${node}:${threadId}:${messageId}`
    if (!engine.inbox.get(noteInboxId(key)) && !engine.chains.holdByRequestKey(key)) {
      if (!this.deps.takes(starting.threadId)) return this.settle(node, threadId, messageId, 'gone')
      const text = await this.read(node, threadId, messageId)
      if (text === undefined || this.closed.signal.aborted) return
      // It may have been deleted or archived while the message was read.
      if (!this.deps.takes(starting.threadId)) return this.settle(node, threadId, messageId, 'gone')
      this.put(key, starting, text)
    }
    await this.settle(node, threadId, messageId, 'taken')
  }

  /**
   * Into the inbox under `key`, as one message of the chain of the run here that started the asking thread, whose
   * person it is from; past the chain's pause limit it waits for a person, who then lets it go in under the same key.
   */
  private put(key: string, { threadId, runId, sender }: Starting, text: string): void {
    const { engine } = this.deps
    const payload: AgentNotePayload = { kind: 'agent_note', ...sender, senderRunId: runId, text: text.slice(0, ROUTED_AGENT_BODY_MAX), attention: 'needed' }
    const admission = engine.store.db.transaction(() => {
      const admitted = engine.chains.admit({ chainId: chainIdOf(engine.store, runId), senderThreadId: sender.senderThreadId, senderRunId: runId, targetThreadId: threadId, kind: 'note', requestKey: key, payload })
      if (admitted.status === 'go') postNote(engine, key, payload, threadId, engine.store.starterOf(runId))
      return admitted
    })
    if (admission.status === 'go') this.deps.arrived(threadId)
    else this.deps.held(engine.chains.get(admission.chainId)?.rootThreadId ?? threadId)
  }

  private starting(node: string, remoteThreadId: string): Starting | undefined {
    const { engine } = this.deps
    const launch = engine.remoteLaunches.getByRemoteThread(node, remoteThreadId)
    if (launch)
      return {
        threadId: launch.launcherThreadId,
        runId: launch.launcherRunId,
        sender: { senderThreadId: qualifyId(node, remoteThreadId), senderTitle: launch.title, senderAccess: 'agent', from: 'launched' }
      }
    const task = engine.remoteSubagents.getByRemoteThread(node, remoteThreadId)
    const delegation = task && engine.delegations.get(task.delegationId)
    if (!delegation) return undefined
    return {
      threadId: delegation.parentThreadId,
      runId: delegation.parentRunId,
      // Named as its parent names it here: by the thread that stands in for it.
      sender: { senderThreadId: task.childThreadId, senderTitle: this.deps.titleOf(task.childThreadId) ?? null, senderAccess: task.readOnly ? 'read_only' : 'agent', from: 'subagent' }
    }
  }

  /** The message's words, naming threads as this computer does; undefined when it waits no more there. */
  private async read(node: string, threadId: string, messageId: string): Promise<string | undefined> {
    const value = await this.call(node, ROUTED_PARENT_MESSAGE_METHOD, { threadId, messageId })
    const port = this.deps.port()
    const self = port?.self?.()
    const named = qualifyRoutedResult(ROUTED_PARENT_MESSAGE_METHOD, value, { node, ...(self ? { self } : {}), placeOf: (computer) => port?.placeOf?.(computer) })
    const text = (named as { text?: unknown } | null)?.text
    return typeof text === 'string' && text ? text : undefined
  }

  private async settle(node: string, threadId: string, messageId: string, outcome: ParentMessageOutcome): Promise<void> {
    await this.call(node, ROUTED_SETTLE_PARENT_MESSAGE_METHOD, { threadId, messageId, outcome }, `parent_message:${messageId}:${outcome}`)
  }

  private async call(node: string, method: string, params: Record<string, unknown>, idem?: string): Promise<unknown> {
    const port = this.deps.port()
    if (!port) throw new Error('No other computer can be reached now.')
    return port.call(node, method, params, { signal: this.closed.signal, ...(idem ? { idem } : {}) })
  }

  private retry(node: string): void {
    if (this.closed.signal.aborted || this.retries.get(node)?.timer) return
    const { first, most } = this.deps.retryMs ?? { first: 5_000, most: 60_000 }
    const wait = this.retries.get(node)?.wait ?? first
    const timer = setTimeout(() => {
      this.retries.set(node, { wait: Math.min(wait * 2, most) })
      void this.work(node)
    }, wait)
    timer.unref?.()
    this.retries.set(node, { timer, wait })
  }

  private forgetRetry(node: string): void {
    clearTimeout(this.retries.get(node)?.timer)
    this.retries.delete(node)
  }
}

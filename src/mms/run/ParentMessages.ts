import { createHash } from 'node:crypto'
import type { Starter } from '../../shared/accessByPerson'
import type { WaitingMessage } from '../../shared/bridge/liveLists'
import type { NodeId } from '../../shared/net'
import type { Thread } from '../../shared/types'
import type { RunStore } from './RunStore'

/**
 * What a thread here asks the thread on another computer that started it (`message_parent`,
 * docs/plans/access-by-person.md "Asking the thread that started you"). This computer needs no right there: the message
 * is kept in the thread's own log, this computer's live lists name it to that computer and to no other, and that
 * computer reads it and says what became of it.
 */

/** The events that hold a message: the whole of it, then what became of it. */
export const PARENT_MESSAGE_EVENT = 'parent.message'

/**
 * `taken`: that thread has it. `gone`: the thread there that started this one is deleted or archived. `stopped`: it
 * waited there at its chain's pause limit, and the person chose Stop.
 */
export const PARENT_MESSAGE_OUTCOMES = ['taken', 'gone', 'stopped'] as const
export type ParentMessageOutcome = (typeof PARENT_MESSAGE_OUTCOMES)[number]

export interface ParentMessage {
  messageId: string
  threadId: string
  /** The run that sent it. */
  runId: string
  /** The computer whose thread started this one. */
  node: string
  text: string
  state: 'waiting' | ParentMessageOutcome
}

/** Whether a thread here has a thread on another computer to ask in this turn. */
export interface StarterThread {
  node: string
  /** False for a thread a person opened there by hand. */
  thread: boolean
  /** Whether that computer started the thread's first turn and this one too. */
  sameStarter: boolean
  /** Whether that computer is one of the owner's own, so that this thread reaches it directly. */
  mine: boolean
}

/** The most named of one thread at once; its next ones follow as these are taken. One held there keeps no other thread's back. */
const NAMED_PER_THREAD = 10

/** A message id is its thread's, never one of the computer's. */
const keyOf = (threadId: string, messageId: string): string => `${threadId}\n${messageId}`

export class ParentMessages {
  /** The messages nobody has taken yet, oldest first; read from the logs when first asked for. */
  private open?: Map<string, ParentMessage>
  private readonly listeners = new Set<(node: string) => void>()

  /** `lost`: tells the asking thread why nobody answers, in the transaction that takes its message off the list. */
  constructor(
    private readonly store: RunStore,
    private readonly threads: { listAllThreads(): Thread[]; getThread(id: string): Thread | undefined },
    private readonly lost: (message: ParentMessage, why: Exclude<ParentMessageOutcome, 'taken'>) => void
  ) {}

  /** The computer that started `threadId`, as run `runId` may ask it; undefined for a thread started here, or by a bot. */
  starterOf(threadId: string, runId: string | undefined): StarterThread | undefined {
    const thread = this.threads.getThread(threadId)
    const from = thread?.startedFrom
    if (!from || thread.startedByBot || thread.lineage) return undefined
    const starters: Starter[] = [this.store.firstStarterOf(threadId), this.store.starterOf(runId)]
    const node = from.node as NodeId
    return { node, thread: Boolean(from.agent), sameStarter: starters.every((starter) => this.store.sameStarter(starter, node)), mine: this.store.sameStarter('local', node) }
  }

  /** Keeps a message for the thread that started its thread, named by `parentMessageId`. */
  add(input: Omit<ParentMessage, 'state'>): void {
    const message: ParentMessage = { ...input, state: 'waiting' }
    const open = this.opened()
    this.write(message)
    open.set(keyOf(message.threadId, message.messageId), message)
    this.tell(message.node)
  }

  /** A message as it is now; undefined when the thread sent none by that id. */
  find(threadId: string, messageId: string): ParentMessage | undefined {
    const row = this.store.db
      .statement(`SELECT payload FROM thread_events WHERE thread_id = ? AND type = ? AND json_extract(payload, '$.messageId') = ? ORDER BY seq DESC LIMIT 1`)
      .get(threadId, PARENT_MESSAGE_EVENT, messageId)
    return row ? (JSON.parse(String(row.payload)) as ParentMessage) : undefined
  }

  /** What waits for the computer `node`, as its live lists name it; a thread that is gone asks nothing any more. */
  waiting(node: string): WaitingMessage[] {
    const named = new Map<string, number>()
    return [...this.opened().values()].flatMap(({ threadId, messageId, node: to }) => {
      const count = named.get(threadId) ?? 0
      if (to !== node || count >= NAMED_PER_THREAD || !this.threads.getThread(threadId)) return []
      named.set(threadId, count + 1)
      return [{ threadId, messageId }]
    })
  }

  /** The message, for the computer it is for and only while it waits. */
  read(node: string, threadId: string, messageId: string): ParentMessage | undefined {
    const message = this.opened().get(keyOf(threadId, messageId))
    return message?.node === node ? message : undefined
  }

  /** That computer says what became of it, and it leaves the list. Said again, it changes nothing. */
  settle(node: string, threadId: string, messageId: string, outcome: ParentMessageOutcome): void {
    const message = this.read(node, threadId, messageId)
    if (!message) return
    this.store.db.transaction(() => {
      // Its words are in the log already.
      this.write({ ...message, text: '', state: outcome })
      if (outcome !== 'taken') this.lost(message, outcome)
    })
    this.opened().delete(keyOf(threadId, messageId))
    this.tell(node)
  }

  /** Called with the computer whose list changed. */
  onChange(listener: (node: string) => void): () => void {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  private opened(): Map<string, ParentMessage> {
    if (this.open) return this.open
    const read = this.store.db.statement('SELECT seq, payload FROM thread_events WHERE thread_id = ? AND type = ? ORDER BY seq')
    const found: Array<{ seq: number; message: ParentMessage }> = []
    for (const thread of this.threads.listAllThreads()) {
      if (!thread.startedFrom?.agent) continue
      const latest = new Map<string, { seq: number; message: ParentMessage }>()
      for (const row of read.all(thread.id, PARENT_MESSAGE_EVENT)) {
        const message = JSON.parse(String(row.payload)) as ParentMessage
        latest.set(message.messageId, { seq: Number(row.seq), message })
      }
      found.push(...[...latest.values()].filter(({ message }) => message.state === 'waiting'))
    }
    found.sort((a, b) => a.seq - b.seq)
    return (this.open = new Map(found.map(({ message }) => [keyOf(message.threadId, message.messageId), message])))
  }

  private write(message: ParentMessage): void {
    this.store.appendEvent({ threadId: message.threadId, runId: message.runId, type: PARENT_MESSAGE_EVENT, payload: message })
  }

  private tell(node: string): void {
    for (const listener of this.listeners) listener(node)
  }
}

/** One id for one request of the sending agent, so a retried call never makes a second message. */
export function parentMessageId(requestKey: string): string {
  return createHash('sha256').update(requestKey).digest('hex').slice(0, 32)
}

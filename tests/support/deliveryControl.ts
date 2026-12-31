/**
 * A turn control for adapter tests with the real delivery path: a `DeliveryController` over a real `queue_messages`
 * table, fed by what the adapter reports through the sink the way the orchestrator feeds it. The sink's tool events
 * build rows in a real `TranscriptAssembler`, whose `foregroundTools` are what a steer waits for; a call a person is
 * asked about (`toolAwaiting`) and a pending question (`questions`) make the turn wait for the person; a compaction
 * holds what waits. Every offer and every report is logged in order.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DeliveryTrigger, ProviderCapabilities, TurnControl, TurnSink } from '../../src/mms/harness/adapter'
import { DeliveryController } from '../../src/mms/orchestrator/DeliveryController'
import { enqueueMessage } from '../../src/mms/queue/ThreadMessageQueue'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { MessageQueue, type QueueOwnership } from '../../src/mms/run/MessageQueue'
import { RunStore } from '../../src/mms/run/RunStore'
import { TranscriptAssembler, type TranscriptStreamState } from '../../src/mms/run/transcript/TranscriptAssembler'
import type { ChatImageAttachment, ChatMessage, QueuedMessage, SteerWaitState } from '../../src/shared/types'

export interface DeliveryControl {
  ctl: TurnControl
  /** The adapter's sink, with the delivery fed from it (call before handing it to the adapter). */
  wrap<S extends TurnSink>(sink: S): S
  /** A queued steer arrives: a person's, or an agent's note (`person: false`). */
  steer(text: string, options?: { person?: boolean; images?: ChatImageAttachment[] }): QueuedMessage
  /** Send now on the wait shown now. */
  interrupt(): { ok: boolean; reason?: string }
  /** What waits now, and why. */
  wait(): SteerWaitState | undefined
  /** The ids of the steers the provider works on and has not answered yet. */
  taken(): string[]
  /** The ownership of the steer with this text now (undefined: read and gone, or never queued). */
  state(text: string): QueueOwnership | undefined
  /** The texts read, in the order the turn read them (one entry per batch). */
  read: string[]
  /** `[event, detail]` in order: offer:<trigger> (its text), providerOwned, consumed, rejected, uncertain, held (the token). */
  log: Array<[string, string]>
  /** Every offer, in order. */
  offers: Array<{ token: string; text: string; trigger: DeliveryTrigger }>
  /** Every wait published, in order (`undefined` once nothing waits). */
  waits: Array<SteerWaitState | undefined>
  /** Lets the queue's change notices and the wakes they cause run. */
  settle(): Promise<void>
  /** The turn is over (`DeliveryController.close`): what the adapter never settled is uncertain. The queue stays readable. */
  endTurn(): void
  close(): void
}

export function deliveryControl(
  caps: Pick<ProviderCapabilities, 'humanSteerMode' | 'agentNoticeDelivery' | 'interrupt'>,
  options: {
    questions?: { pending: () => boolean; on?(event: string, listener: () => void): unknown; off?(event: string, listener: () => void): unknown }
    /** Batch tokens `batch-1`, `batch-2`, … (for a replayed transcript that names them), not random ones. */
    countedTokens?: boolean
  } = {}
): DeliveryControl {
  const root = mkdtempSync(join(tmpdir(), 'mousse-delivery-control-'))
  const store = new RunStore(new ProfileDatabase({ profileHome: root }))
  const queue = new MessageQueue(store.db)
  queue.setThreadDirs(() => root)
  const rows: ChatMessage[] = []
  const state: TranscriptStreamState = { activeAssistantMessageId: null, activeThinkingMessageId: null, activeToolCallMessageIds: new Map(), callToMessage: new Map() }
  const assembler = new TranscriptAssembler({
    getMessage: (id) => rows.find((row) => row.id === id),
    addMessage: (row) => void rows.push(row),
    updateMessage: (row) => {
      const index = rows.findIndex((entry) => entry.id === row.id)
      if (index !== -1) rows[index] = row
    },
    removeMessage: () => undefined,
    emitAdded: () => undefined,
    emitUpdated: () => undefined,
    persist: () => undefined,
    setPhase: () => undefined
  }, state)
  const awaiting = new Set<string>()
  const read: string[] = []
  const log: Array<[string, string]> = []
  const offers: Array<{ token: string; text: string; trigger: DeliveryTrigger }> = []
  const waits: Array<SteerWaitState | undefined> = []
  let wait: SteerWaitState | undefined
  let taken: string[] = []
  const byText = new Map<string, string>()
  let batches = 0
  const controller = new DeliveryController({
    runId: 'run',
    threadId: 'thread',
    caps,
    queue,
    foreground: () => assembler.foregroundTools(awaiting).map((tool) => ({ callId: tool.callId, name: tool.toolName, ...(tool.detail ? { detail: tool.detail } : {}), ...(tool.safeToStop ? { safeToStop: true as const } : {}) })),
    asking: () => awaiting.size > 0 || options.questions?.pending() === true,
    taking: () => undefined,
    subscribe: (wake) => {
      const questions = options.questions
      if (!questions?.on || !questions.off) return () => {}
      questions.on('pending', wake)
      questions.on('cleared', wake)
      return () => {
        questions.off?.('pending', wake)
        questions.off?.('cleared', wake)
      }
    },
    consume: (items, token) => {
      read.push(items.map((item) => item.content).join('\n'))
      for (const item of items) {
        queue.markConsumed(item.id, token, { msgId: item.id, transcript: [], context: [] })
        queue.finishConsumed(item.id, token)
      }
    },
    publish: (next, ids) => {
      wait = next
      taken = ids
      waits.push(next)
    },
    ...(options.countedTokens ? { newToken: () => `batch-${++batches}` } : {})
  })
  const logged = <A extends unknown[]>(event: string, report: (token: string, ...rest: A) => void) =>
    (token: string, ...rest: A): void => {
      log.push([event, token])
      report(token, ...rest)
    }
  const ctl: TurnControl = {
    delivery: {
      register: (delivery) => controller.register({
        offer: (batch, trigger: DeliveryTrigger) => {
          log.push([`offer:${trigger}`, batch.text])
          offers.push({ token: batch.token, text: batch.text, trigger })
          return delivery.offer(batch, trigger)
        }
      }),
      atBoundary: () => controller.atBoundary(),
      writingReply: (writing) => controller.writingReply(writing),
      providerOwned: logged('providerOwned', (token: string, opts?: { until?: 'turn_end' }) => controller.providerOwned(token, opts)),
      taken: (token: string) => controller.taken(token),
      consumed: logged('consumed', (token) => controller.consumed(token)),
      rejected: logged('rejected', (token, opts?: { until?: 'turn_end' }) => controller.rejected(token, opts)),
      uncertain: logged('uncertain', (token) => controller.uncertain(token)),
      held: logged('held', (token) => controller.held(token))
    },
    heartbeat: () => {}
  }
  return {
    ctl,
    wrap: <S extends TurnSink>(sink: S): S => {
      // Own properties: callers spread a sink.
      const wrapped = { ...sink } as S
      wrapped.tool = (event) => {
        assembler.tool(event)
        sink.tool(event)
        controller.wake()
      }
      wrapped.toolAwaiting = (callId, waiting) => {
        sink.toolAwaiting?.(callId, waiting)
        if (waiting) awaiting.add(callId)
        else awaiting.delete(callId)
        controller.wake()
      }
      wrapped.compaction = (phase) => {
        sink.compaction(phase)
        controller.setCompacting(phase === 'start')
      }
      return wrapped
    },
    steer: (text, steerOptions) => {
      let item!: QueuedMessage
      queue.mutate('thread', (items) => {
        const added = enqueueMessage(items, {
          threadId: 'thread',
          content: text,
          intent: 'steer',
          steerRunId: 'run',
          ...(steerOptions?.images?.length ? { images: steerOptions.images } : {}),
          ...(steerOptions?.person === false ? { origin: { kind: 'agent', threadId: 'sender', runId: 'sender-run' } } : {})
        })
        item = added.item
        return added.items
      })
      byText.set(text, item.id)
      return item
    },
    interrupt: () => (wait ? controller.interrupt(wait.waitRev) : { ok: false, reason: 'nothing waits' }),
    wait: () => wait,
    taken: () => taken,
    state: (text) => {
      const id = byText.get(text)
      return id ? queue.ownership(id)?.state : undefined
    },
    read,
    log,
    offers,
    waits,
    settle: async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve()
    },
    endTurn: () => controller.close(),
    close: () => {
      controller.close()
      try {
        store.db.close()
      } catch {
        /* already closed */
      }
      rmSync(root, { recursive: true, force: true })
    }
  }
}

/**
 * A bare delivery port for session-level tests: the test offers batches to whatever the session registered (as
 * Send now by default) and reads back what was reported for each token.
 */
export function fakeDelivery() {
  let handler: { offer: (batch: import('../../src/mms/harness/adapter').DeliveryBatch, trigger: DeliveryTrigger) => void | Promise<void> } | undefined
  const reports: Array<[string, string]> = []
  let seq = 0
  const port: import('../../src/mms/harness/adapter').TurnDeliveryPort = {
    register: (delivery) => {
      handler = delivery
      return () => {
        if (handler === delivery) handler = undefined
      }
    },
    atBoundary: async () => false,
    providerOwned: (token) => void reports.push(['providerOwned', token]),
    taken: () => {},
    consumed: (token) => void reports.push(['consumed', token]),
    rejected: (token) => void reports.push(['rejected', token]),
    uncertain: (token) => void reports.push(['uncertain', token]),
    held: (token) => void reports.push(['held', token])
  }
  return {
    port,
    reports,
    registered: () => handler !== undefined,
    /** Offers `text` (with `images`) as one batch; returns its token. */
    offer(text: string, trigger: DeliveryTrigger = 'interrupt', options: { images?: ChatImageAttachment[]; person?: boolean; canProceed?: () => boolean } = {}): string {
      const token = `batch-${++seq}`
      const images = options.images ?? []
      void handler?.offer({
        token,
        messages: [{ messageId: token, text, person: options.person ?? true, ...(images.length ? { images } : {}) }],
        text,
        images,
        person: options.person ?? true,
        owned: [],
        canProceed: () => options.canProceed?.() ?? true
      }, trigger)
      return token
    },
    /** Send now for batches the provider owns already (`owned`, by token): a batch with no message of its own. */
    interruptOwned(owned: string[], canProceed: () => boolean = () => true): string {
      const token = `batch-${++seq}`
      void handler?.offer({
        token,
        messages: [],
        text: '',
        images: [],
        person: false,
        owned: owned.map((entry) => ({ token: entry, messages: [] })),
        canProceed
      }, 'interrupt')
      return token
    }
  }
}

/**
 * A scripted adapter's delivery: a batch it takes (`take`) is read at once; one it does not take waits for the turn's
 * end. Returns the unregister.
 */
export function readOffers(ctl: TurnControl, take: (batch: import('../../src/mms/harness/adapter').DeliveryBatch) => boolean): () => void {
  return ctl.delivery.register({
    offer: (batch) => (take(batch) ? ctl.delivery.consumed(batch.token) : ctl.delivery.rejected(batch.token, { until: 'turn_end' }))
  })
}

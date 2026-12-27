import { actionDigest, maskedActionData } from '../actions/BotActions'
import type { BotLane } from '../../../shared/bots/personal/definition'
import { isGroupMentionRow } from '../../../shared/bots/personal/botMessages'
import { memoryToolOf } from '../../../shared/bots/personal/memory'
import type { ChatMessage, ThreadData } from '../../../shared/types'
import type { BotJournal, BotJournalInput, BotStoreTx, BotWorkerCapture } from '../seams'
import type { BotWorkerRun } from '../store/BotStore'
import { BotJournalError, type BotMemoryStore } from './BotMemoryStore'
import { readAskComplete } from '../askComplete'
import { workerSession } from './sessionGeneration'
import { startupPhase } from '../../startup/startupTiming'

/**
 * Capture (docs/plans/bot-context.md §4): copies the assistant and tool rows of every bot dispatch
 * into the journal. It reads threads through `ThreadDataStore.loadThreadData` (transactional
 * generations may be canonical), never `messages.json`, and keeps a cursor per thread in
 * `bot_memory_state`, so a run after a crash copies only what is new. Every row is keyed
 * `<threadId>:<messageId>`, so copying twice adds nothing. WP2's engine calls it after every
 * dispatch and once at startup (`catchUp`). Works may use one thread after another: each row is copied for the work whose
 * dispatch wrote it, whichever sync copies it. A chat reply is journaled once: its chat row (`bm:<id>`)
 * names its thread message and stands for it, whichever of the two is written first, and after a
 * Forget of it too (`BotMemoryStore.putCaptured`).
 */

/** A bot thread to copy: the home thread is the chat lane; run and consult threads, their activation's lane. */
export interface BotThreadRef {
  botId: string
  threadId: string
  lane: BotLane
  activationId?: string | null
}

export interface BotJournalCaptureOptions {
  store: BotMemoryStore
  /** `ThreadDataStore.loadThreadData`. */
  readThread: (threadId: string) => Pick<ThreadData, 'messages'> | undefined
  /**
   * `ThreadDataStore.transcriptStamp`: what the thread's transcript files look like, without reading them. The startup
   * catch-up skips a thread whose stamp is the one its last copy saw, so it reads only threads written since.
   */
  transcriptStamp?: (threadId: string) => string | undefined
  /** Every bot thread, for the startup catch-up. */
  listThreads: () => BotThreadRef[]
  /** Whether a bot thread is one of its work's subagents' (`BotStore.threadRole`): its rows are marked as theirs. */
  isSubagentThread?: (threadId: string) => boolean
  asksFirstEnabled?: () => boolean
  /**
   * Whether a turn answers a person in a chat Group: its run when the thread names one, else the activation the copy is
   * for. Nothing of such a turn is journaled, so no search, summary or later turn of the bot's private chat reads it.
   */
  groupTurn?: (turn: { runId?: string; activationId?: string | null }) => boolean
  /**
   * Whether a source of the bot's went since the message's run started (`BotStore.runSessionEnded`): what that run said may
   * hold it, so it is never copied, by a late sync, the startup catch-up or a transcript read again from its start.
   */
  endedSession?: (botId: string, runId: string | undefined) => boolean
  /**
   * The dispatches of a work's own thread, undefined for any other (`BotStore.workerRuns`): several works may use one, one
   * after the other, so each row is copied for the work whose dispatch wrote it, never for the one that asks.
   */
  workerRuns?: (botId: string, threadId: string) => BotWorkerRun[] | undefined
  log?: (message: string, error?: unknown) => void
}

/** How a subagent's rows begin in the journal: what its work's helper did or said, never the bot to its owner. */
export const SUBAGENT_JOURNAL_PREFIX = '[subagent] '

interface Cursor {
  /** Messages at the start of the thread that are copied and settled. */
  n: number
  /** The id of message `n - 1`, so a rewritten transcript is copied again from the start. */
  lastId: string | null
  /** The transcript's stamp (`transcriptStamp`) taken before the read this cursor came from. */
  stamp?: string
  /** What that copy proved of a work's thread (`workerCaptured`), under the bot's session generation then. */
  worker?: Omit<BotWorkerCapture, 'threadId'> & { stamp: string }
}

type CapturedRow = BotJournalInput & { at: string }

/** Presentation-only rows and hidden reasoning: never journaled. */
const SKIPPED_KINDS: ReadonlySet<string> = new Set([
  'thinking', 'progress', 'warning', 'context_compaction', 'context_cleared', 'context_handoff', 'plan_card', 'skill_loaded', 'provider_retry'
])
const CALL_KINDS: ReadonlySet<string> = new Set(['tool_call', 'mcp_tool_call', 'build_tool_call'])
const RESULT_KINDS: ReadonlySet<string> = new Set(['mcp_tool_result', 'build_tool_result'])
/** Tool inputs larger than this stay out of the row's JSON; the row's text keeps their head and tail. */
const MAX_INPUT_JSON_CHARS = 16 * 1024

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

/** The refs a memory call names (`m12`, `m12v2`, `j123`), never its free text. */
function memoryRefsOf(input: unknown): string[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return []
  const args = input as Record<string, unknown>
  const values = [args.id, args.replaces, args.ref, ...(Array.isArray(args.refs) ? args.refs : [])]
  return [...new Set(values.filter((value): value is string => typeof value === 'string' && /^[mj]\d{1,15}(?:v\d{1,9})?$/.test(value.trim())).map((value) => value.trim()))].slice(0, 100)
}

/** A row still being written when it was read: a tool call that had not returned. */
export function unsettled(message: ChatMessage): boolean {
  return message.toolCall?.status === 'processing' || message.activity?.status === 'running'
}

/**
 * The journal rows one thread message becomes: assistant text as `bot_msg`; a tool call as a
 * `tool_call` row with its input, and its response head as a `tool_result` row from outside;
 * every other non-presentation row the dispatch was given (its prompt, a wall answer) as a
 * `notice` from Mousse.
 */
export function capturedRows(message: ChatMessage, ref: BotThreadRef, subagent = false, maskArguments = false, heldDigests: ReadonlySet<string> = new Set()): CapturedRow[] {
  const rows = botRows(message, ref, maskArguments, heldDigests)
  if (!subagent) return rows
  // A subagent of the bot's work: what it said is data it returned to the work (like a tool's result, from outside),
  // and its calls are not the bot's, so search, the packs and an export never show them as the bot's own words.
  return rows.map((row) => ({
    ...row,
    ...(row.kind === 'bot_msg' ? { kind: 'tool_result' as const, external: true } : {}),
    who: row.who === 'bot' ? 'tool' : row.who,
    text: `${SUBAGENT_JOURNAL_PREFIX}${row.text}`,
    json: { ...(row.json && typeof row.json === 'object' ? row.json as Record<string, unknown> : {}), subagent: true }
  }))
}

function botRows(message: ChatMessage, ref: BotThreadRef, maskArguments = false, heldDigests: ReadonlySet<string> = new Set()): CapturedRow[] {
  const kind = message.kind ?? 'message'
  if (SKIPPED_KINDS.has(kind) || message.role === 'system') return []
  const base = {
    botId: ref.botId,
    lane: ref.lane,
    ...(ref.activationId ? { activationId: ref.activationId } : {}),
    threadId: ref.threadId,
    at: message.timestamp || new Date(0).toISOString()
  }
  const key = `${ref.threadId}:${message.id}`
  if (CALL_KINDS.has(kind)) {
    const activity = message.activity
    const tool = message.toolCall?.toolName ?? activity?.toolName ?? message.toolCall?.title ?? 'tool'
    let input = message.toolCall?.input ?? (activity && 'input' in activity ? activity.input : undefined)
    // The progress journal owns this text. A captured JSON copy would outlive Forget.
    if (/(?:^|__)run_report$/.test(tool) && input && typeof input === 'object') {
      const { leftOff: _leftOff, ...report } = input as Record<string, unknown>
      input = report
    }
    // Claims belong only to their redactable journal entries, including when the call was refused.
    const wrappedItem = /(?:^|__)use_tool$/.test(tool) && (input as { tool?: unknown } | undefined)?.tool === 'item_save'
    if (wrappedItem || (/(?:^|__)item_save$/.test(tool) && input && typeof input === 'object' && ('found' in input || 'reliesOn' in input)))
      return [{ ...base, kind: 'tool_call', sourceKey: key, who: 'bot', text: 'item_save', json: { tool: 'item_save' } }]
    const memory = memoryToolOf(tool)
    if (memory) {
      // A memory call is kept by its refs alone: its text, query or reason restates what a forget
      // removes, and its result repeats rows the journal already holds.
      const refs = memoryRefsOf(input)
      return [{ ...base, kind: 'tool_call', sourceKey: key, who: 'bot', text: [memory, ...refs].join(' '), json: { tool: memory, ...(refs.length ? { refs } : {}) } }]
    }
    // A card is kept by its kind alone: its words are on the message it went with, whose row Forget removes; a copy here
    // would outlive that. Its result says nothing of it.
    if (/(?:^|__)show_card$/.test(tool)) {
      const type = (input as { card?: { type?: unknown } } | undefined)?.card?.type
      const kind = typeof type === 'string' && /^[a-z]{1,20}$/.test(type) ? type : undefined
      return [{ ...base, kind: 'tool_call', sourceKey: key, who: 'bot', text: ['show_card', ...(kind ? [kind] : [])].join(' '), json: { tool: 'show_card', ...(kind ? { card: kind } : {}) } }]
    }
    const held = maskArguments && input !== undefined && heldDigests.has(actionDigest(input))
    if (maskArguments) input = maskedActionData(input) as typeof input
    const inputText = input === undefined ? '' : safeJson(input)
    const rows: CapturedRow[] = [{
      ...base,
      kind: 'tool_call',
      ...(held ? { external: true } : {}),
      sourceKey: key,
      who: 'bot',
      text: `${tool} ${inputText || message.toolCall?.summary || ''}`.trim(),
      json: { tool, ...(input !== undefined && inputText.length <= MAX_INPUT_JSON_CHARS ? { input } : {}) }
    }]
    const response = message.toolCall?.response ?? (activity && 'output' in activity ? activity.output : undefined)
    if (typeof response === 'string' && response)
      rows.push({ ...base, kind: 'tool_result', sourceKey: `${key}:result`, who: 'tool', external: true, text: response, json: { tool } })
    return rows
  }
  if (RESULT_KINDS.has(kind)) {
    const tool = message.toolCall?.toolName ?? message.toolCall?.title ?? 'tool'
    if (memoryToolOf(tool)) return []
    const text = message.toolCall?.response ?? message.content
    return text ? [{ ...base, kind: 'tool_result', sourceKey: key, who: 'tool', external: true, text, json: { tool } }] : []
  }
  const images = message.images?.length ? `\n[${message.images.length} image${message.images.length === 1 ? '' : 's'}]` : ''
  // A bot's own words are kept without the ask-complete marker, as its chat shows them (`readAskComplete`).
  const content = message.role === 'assistant' ? readAskComplete(message.content ?? '').text : message.content ?? ''
  const text = `${content}${images}`.trim()
  if (!text) return []
  if (message.role === 'assistant') return [{ ...base, kind: 'bot_msg', sourceKey: key, who: 'bot', text }]
  return [{ ...base, kind: 'notice', sourceKey: key, who: 'mousse', text }]
}

type PlacedRow = {
  /** The run the thread says wrote the row, or the one whose turn it stands in. */
  runId?: string
  /** That run's dispatch; undefined when it can't be told (or is another turn's, such as the owner's own). */
  run?: BotWorkerRun
}

/**
 * Whose each row of a work's thread is. A turn's end marks every row of it (`turnId`); while it runs, its prompt is marked
 * and its calls name their run. A row with neither is of the turn it stands in, unless an earlier turn's row came after a
 * later one's: from there nobody can tell.
 */
function placeRows(messages: readonly ChatMessage[], runs: readonly BotWorkerRun[]): PlacedRow[] {
  const order = new Map(runs.flatMap((run, index) => run.runId ? [[run.runId, index] as const] : []))
  let at = -1
  let current: PlacedRow = {}
  return messages.map((message) => {
    const runId = message.turnId ?? message.activity?.runId
    if (!runId) return current
    const index = order.get(runId)
    const placed: PlacedRow = { runId, ...(index === undefined ? {} : { run: runs[index]! }) }
    current = index !== undefined && index < at ? {} : placed
    at = Math.max(at, index ?? -1)
    return placed
  })
}

/**
 * The refs of `BotStore.captureThreads()` rows: a run's thread is its activation's (`workerRuns` tells whose each row is
 * when several used it); a home or
 * context thread serves many activations, so its new rows belong to the latest dispatch that ran
 * there (a consult inside a chat is the chat's). Without one, the home and notices threads are the chat and a
 * context thread a run.
 */
export function botThreadsForCatchUp(threads: ReadonlyArray<{ threadId: string; botId: string; role: string; activationId: string | null; lastActivation?: { id: string; lane: BotLane } | null }>): BotThreadRef[] {
  // Nothing said on the Groups thread is the private memory's.
  return threads.filter((thread) => thread.role !== 'groups').map((thread) => {
    if (thread.role === 'activation' && thread.activationId) return { botId: thread.botId, threadId: thread.threadId, lane: 'run', activationId: thread.activationId }
    const last = thread.lastActivation
    if (last) return { botId: thread.botId, threadId: thread.threadId, lane: last.lane, activationId: last.id }
    return { botId: thread.botId, threadId: thread.threadId, lane: thread.role === 'home' || thread.role === 'notices' ? 'chat' : 'run', activationId: thread.activationId }
  })
}

export type BotJournalCapture = BotJournal & {
  /** One thread, synchronously: what `syncThread` runs. Returns how many rows it handed to the journal. */
  syncNow(ref: BotThreadRef): number
}

export function createBotJournal(options: BotJournalCaptureOptions): BotJournalCapture {
  const { store } = options
  const log = options.log ?? (() => {})

  const stampOf = (threadId: string): string | undefined => {
    try {
      return options.transcriptStamp?.(threadId)
    } catch {
      // No stamp: the thread is read, as it would be without one.
      return undefined
    }
  }

  const syncNow = (ref: BotThreadRef, catchingUp = false): number => {
    const cursorKey = `cursor:${ref.threadId}`
    // Taken before the read: a write during or after it gives the next look a different stamp.
    const stamp = stampOf(ref.threadId)
    if (catchingUp && stamp !== undefined && store.getState<Cursor>(ref.botId, cursorKey)?.stamp === stamp) return 0
    let messages: ChatMessage[]
    try {
      messages = options.readThread(ref.threadId)?.messages ?? []
    } catch (error) {
      // An unreadable thread is not a journal failure: the cursor stays, and the next sync retries.
      log(`bot memory: thread ${ref.threadId} could not be read for capture`, error)
      const kept = store.getState<Cursor>(ref.botId, cursorKey)
      if (kept?.worker) store.write(() => store.setState(ref.botId, cursorKey, { ...kept, worker: undefined }))
      return 0
    }
    let subagent = false
    try {
      subagent = options.isSubagentThread?.(ref.threadId) === true
    } catch (error) {
      // Not known: the thread waits for the next sync rather than being copied as the bot's own words.
      log(`bot memory: thread ${ref.threadId} could not be told apart`, error)
      return 0
    }
    return store.write(() => {
      const saved = store.getState<Cursor>(ref.botId, cursorKey)
      let start = saved && saved.n <= messages.length && (saved.n === 0 || messages[saved.n - 1]?.id === saved.lastId) ? saved.n : 0
      let settledPrefix = true
      let deferred = false
      let written = 0
      const runs = options.workerRuns?.(ref.botId, ref.threadId)
      // Placed from the thread's first row, wherever the cursor stands.
      const placed = runs ? placeRows(messages, runs) : undefined
      const works = new Set(runs?.map((run) => run.activationId))
      const digests = new Map<string | undefined, ReadonlySet<string>>()
      /** The calls held for the owner: of the row's own work, or of every work here when it can't be told whose it is. */
      const heldBy = (activationId: string | null | undefined): ReadonlySet<string> => {
        const key = activationId ?? undefined
        if (!digests.has(key)) digests.set(key, options.asksFirstEnabled?.() !== true ? new Set()
          : new Set((key ? [key] : [...works]).flatMap((id) => [...store.storedActionDigests(id)])))
        return digests.get(key)!
      }
      /** Whose the row is: with one work here all of it is that work's; with more, only what its run says. */
      const rowRef = (index: number): BotThreadRef => {
        if (!placed || works.size === 0) return ref
        return { ...ref, activationId: placed[index]!.run?.activationId ?? (works.size === 1 ? [...works][0]! : undefined) }
      }
      // A notices thread holds turns of the private chat and of Groups: each message is its own turn's, never the latest's.
      let runId = messages.slice(0, start).reverse().find((message) => message.turnId)?.turnId
      const inGroup = new Map<string | undefined, boolean>()
      const ended = new Map<string | undefined, boolean>()
      const isEnded = (id: string | undefined): boolean => {
        if (!ended.has(id)) ended.set(id, options.endedSession?.(ref.botId, id) === true)
        return ended.get(id)!
      }
      for (let index = start; index < messages.length; index++) {
        const message = messages[index]!
        const own = rowRef(index)
        runId = placed ? placed[index]!.runId : message.turnId ?? runId
        // Another work's turn still runs here: its own end copies it, whole and marked.
        const run = placed?.[index]!.run
        if (!catchingUp && run && !run.ended && run.activationId !== ref.activationId) {
          settledPrefix = false
          deferred = true
          continue
        }
        const refused = isEnded(runId)
        // One never copied has nothing left to settle: the cursor passes it.
        const partial = !refused && (unsettled(message) || placed !== undefined && message.streaming === true)
        if (!inGroup.has(runId)) inGroup.set(runId, options.groupTurn?.({ runId, activationId: own.activationId }) === true)
        const held = heldBy(own.activationId)
        if (!refused && !inGroup.get(runId)) for (const row of capturedRows(message, own, subagent, held.size > 0, held)) {
          store.putCaptured(row, partial)
          written++
        }
        if (partial) settledPrefix = false
        if (settledPrefix) start = index + 1
      }
      const lastId = messages[start - 1]?.id ?? null
      const worker = runs && placed && stamp !== undefined && stampOf(ref.threadId) === stamp
        ? provenWorker(ref, messages, runs, placed, isEnded) : undefined
      const next: Cursor = { n: start, lastId, ...(stamp !== undefined && !deferred ? { stamp } : {}), ...(worker ? { worker: { ...worker, stamp: stamp! } } : {}) }
      if (JSON.stringify(saved) !== JSON.stringify(next)) store.setState(ref.botId, cursorKey, next)
      return written
    })
  }

  /** The dispatch that last ran in a work's thread, when it has ended on the bot's session of now. */
  const lastWorker = (botId: string, threadId: string, runs: readonly BotWorkerRun[]): (BotWorkerRun & { runId: string }) | undefined => {
    const last = runs.at(-1)
    const session = workerSession(store.db, botId, threadId)
    if (!last?.runId || !last.started || runs.some((run) => !run.ended) || session?.activationId !== last.activationId || session.n !== last.n) return undefined
    return { ...last, runId: last.runId }
  }

  /**
   * What `workerCaptured` answers with, read from the thread and the journal themselves: every dispatch that ran has its
   * rows, in the order they ran; every message and call is marked with the dispatch that wrote it, and the journal holds
   * whole what is copied of it. What a dispatch before a Forget wrote was not copied, and needs only its mark.
   */
  const provenWorker = (ref: BotThreadRef, messages: readonly ChatMessage[], runs: readonly BotWorkerRun[], placed: readonly PlacedRow[], isEnded: (runId: string) => boolean): Omit<BotWorkerCapture, 'threadId'> | undefined => {
    const last = lastWorker(ref.botId, ref.threadId, runs)
    if (!last || isEnded(last.runId)) return undefined
    const seen = new Set<string>()
    let at = -1
    for (const [index, message] of messages.entries()) {
      if (unsettled(message) || message.streaming) return undefined
      const run = message.turnId ? placed[index]!.run : undefined
      if (message.turnId || message.activity?.runId) {
        const turn = run ? runs.indexOf(run) : -1
        if (!run || turn < at || (message.activity?.runId ?? message.turnId) !== message.turnId) return undefined
        at = turn
        seen.add(message.turnId!)
      }
      const own = { ...ref, ...(run ? { activationId: run.activationId } : {}) }
      const plain = capturedRows(message, own)
      const kind = message.kind ?? 'message'
      if (!plain.length && !CALL_KINDS.has(kind) && !RESULT_KINDS.has(kind)) continue
      if (!run) return undefined
      // Its arguments are masked when its work held a call by the time it was copied.
      if (!isEnded(run.runId!) && ![plain, capturedRows(message, own, false, true)].some((rows) => rows.every((row) => store.holdsCaptured(row)))) return undefined
    }
    if (runs.some((run) => run.started && !(run.runId && seen.has(run.runId)))) return undefined
    return { activationId: last.activationId, n: last.n, runId: last.runId }
  }

  const workerCaptured = ({ botId, threadId, activationId }: { botId: string; threadId: string; activationId: string }): BotWorkerCapture | undefined => {
    const worker = store.getState<Cursor>(botId, `cursor:${threadId}`)?.worker
    const last = worker && lastWorker(botId, threadId, options.workerRuns?.(botId, threadId) ?? [])
    if (!last || last.activationId !== activationId || worker.activationId !== activationId || worker.n !== last.n || worker.runId !== last.runId) return undefined
    return worker.stamp === stampOf(threadId) ? { threadId, activationId, n: last.n, runId: last.runId } : undefined
  }

  return {
    appendInTx: (tx: BotStoreTx, row: BotJournalInput) => {
      if (row.sourceKey.startsWith('bm:') && isGroupMentionRow(row.sourceKey.slice(3))) return
      if (row.activationId && options.groupTurn?.({ activationId: row.activationId })) return
      store.appendInTx(tx, row)
    },
    syncThread: async (input) => {
      syncNow(input)
    },
    catchUp: async () => {
      let threads: BotThreadRef[]
      try {
        threads = startupPhase('start.botReconcile.threads', options.listThreads)
      } catch (error) {
        throw new BotJournalError(error)
      }
      // One thread that cannot be copied never stops the others; a bot whose journal cannot be
      // written is returned, so the engine marks it stuck.
      const failedBots = new Set<string>()
      for (const thread of threads) {
        if (failedBots.has(thread.botId)) continue
        try {
          syncNow(thread, true)
        } catch (error) {
          log(`bot memory: thread ${thread.threadId} could not be caught up`, error)
          if (error instanceof BotJournalError) failedBots.add(thread.botId)
        }
      }
      return { failedBots: [...failedBots] }
    },
    workerCaptured,
    syncNow: (ref) => syncNow(ref)
  }
}

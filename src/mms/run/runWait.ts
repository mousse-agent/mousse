import { ROUTED_RUN_WAIT_MAX_MS } from '../../shared/bridge/routed'
import { nextTurnComes, readRunResultText } from './delegation/hold'
import { carriesOn, handOffOf } from './restartContinuation'
import type { RunEngine } from './RunEngine'
import { TERMINAL_RUN_STATUSES, type RunRecord, type RunStatus } from './types'
import { waitUntil } from './waitUntil'
import { goesOnByItself, workAfter } from './workChain'

/**
 * `runs.wait` on the computer that runs the thread (issue #1160): `thread_wait` of an agent on another computer. It waits
 * at most `ROUTED_RUN_WAIT_MAX_MS` for a run of the thread to end, or to wait on a person (a question, an approval or an
 * MCP request: nothing an agent elsewhere may answer), and answers from this computer's run events.
 *
 * - With `runId`, that run; a usage-limit pause, or a restart, that hands it on to the run continuing it is followed, as
 *   on one computer, and so is a message that joined a running reply into the run that read it.
 * - Without, the run that is active or paused now, else the next one waiting to start. A thread with no run but a message
 *   in its queue is never answered `idle`: the wait goes on until a run starts (or it times out).
 */

/** A run as a wait reports it: its id and status, and what a reader of another computer may act on. */
export interface RunWaitRun {
  runId: string
  status: RunStatus
  error?: string
  interruptedBy?: unknown
  /** With `interruptedBy: 'daemon_restart'`: why the daemon went down (`RunOutcome.restartCause`). */
  restartCause?: unknown
  pause?: { reason?: unknown; until: string; estimated?: unknown }
}

export interface RunWaitReply {
  /**
   * finished: the run ended. needs_input: it waits on a person there. timeout: still going (or, with `pending`, about to
   * start). idle: nothing to wait for.
   */
  status: 'finished' | 'needs_input' | 'timeout' | 'idle'
  run?: RunWaitRun
  /** The run the wait was asked about, when a usage-limit pause handed it on to `run`. */
  continuedFrom?: string
  /** Earlier runs verified on the computer that owns this thread, for matching pending notifications. */
  ancestorRunIds?: string[]
  /** What waits on a person there: how many requests. */
  needsInput?: { requests: number }
  /** Why a thread with no running work is not idle: a run is preparing, or a message waits in its queue. */
  pending?: 'preparing' | 'queued_message'
  /** A finished run's final text, cut to `resultMaxChars`; `resultChars` is its full length when it was cut. */
  resultText?: string
  resultChars?: number
  /**
   * With `finished`: whether that run's work goes on by itself after `nextRunIds`, as subagents of it still work or what
   * one told it starts the thread's next turn; what others started there says nothing. With `idle`: whether the thread goes on at all.
   * A computer before this field leaves it out: then it is not known.
   */
  more?: boolean
  /** With `finished`: the runs there that carried that run's work on so far, oldest first, at most the newest `NEXT_RUNS_MAX`. */
  nextRunIds?: string[]
  /** With `idle`: the thread's newest run, which ended. */
  lastRun?: RunWaitRun
}

export interface RunWaitDeps {
  engine: RunEngine
  /** Requests in the thread that wait on a person now. */
  waitingOnPerson(threadId: string): number
  /** Messages waiting in the thread's queue. */
  queued(threadId: string): number
  /** What run `runId` replied, from the thread's transcript: for a run the thread went on with by itself, whose text is not kept apart. */
  reply?(threadId: string, runId: string): string | undefined
  /** How often a wait looks for a request that waits on a person (they are not run events). */
  pollMs?: number
}

const ERROR_MAX_CHARS = 1_000
const NEXT_RUNS_MAX = 200

function runView(run: RunRecord): RunWaitRun {
  const outcome = run.outcome
  const pause = outcome?.pause
  return {
    runId: run.runId,
    status: run.status,
    ...(outcome?.error ? { error: outcome.error.slice(0, ERROR_MAX_CHARS) } : {}),
    ...(outcome?.interruptedBy ? { interruptedBy: outcome.interruptedBy } : {}),
    ...(outcome?.restartCause ? { restartCause: outcome.restartCause } : {}),
    ...(run.status === 'paused' && pause ? { pause: { reason: pause.reason, until: pause.until, estimated: pause.estimated } } : {})
  }
}

/** Run id and any earlier runs it legitimately continues (pause or restart hand-off), newest first. */
export function runLineageIds(engine: Pick<RunEngine, 'getRun'>, run: RunRecord, continuedFrom?: string): string[] {
  const ids: string[] = [run.runId]
  const seen = new Set<string>(ids)
  let current: RunRecord | null = run
  for (let hops = 0; hops < 20 && current; hops += 1) {
    const earlierId = current.outcome?.continuationOf
    if (!earlierId || seen.has(earlierId)) break
    const earlier = engine.getRun(earlierId)
    if (!earlier || earlier.threadId !== run.threadId) break
    const handOff = handOffOf(earlier)
    if (!handOff || !carriesOn(handOff, current)) break
    ids.push(earlierId)
    seen.add(earlierId)
    current = earlier
  }
  if (continuedFrom && !seen.has(continuedFrom)) ids.push(continuedFrom)
  return ids
}

/** One wait. Never throws for a run that is not there: the routed row already checked `runId` belongs to the thread. */
export async function waitOnRun(
  deps: RunWaitDeps,
  request: { threadId: string; runId?: string; timeoutMs: number; resultMaxChars: number; signal?: AbortSignal }
): Promise<RunWaitReply> {
  const { engine } = deps
  const { threadId } = request
  const timeoutMs = Math.max(0, Math.min(request.timeoutMs, ROUTED_RUN_WAIT_MAX_MS))
  let target = request.runId
  let continuedFrom: string | undefined
  /** Every run that handed on to the one that answers: none of them comes after it. */
  const handedOn = new Map<string, RunRecord>()

  /** The run that answers for `run`: itself, or the run a pause or a restart handed it on to. */
  const followed = (run: RunRecord): RunRecord => {
    let current = run
    for (let hops = 0; hops < 20 && TERMINAL_RUN_STATUSES.has(current.status); hops++) {
      // Its message joined a running reply: that run answers it.
      const joined = current.outcome?.joinedRunId ? engine.getRun(current.outcome.joinedRunId) : null
      if (joined) {
        continuedFrom ??= current.runId
        handedOn.set(current.runId, current)
        current = joined
        continue
      }
      const handOff = handOffOf(current)
      if (!handOff) break
      const from = current.runId
      const next = engine.listRuns(threadId, { limit: 20 }).find((entry) => entry.outcome?.continuationOf === from && carriesOn(handOff, entry))
      if (!next) break
      continuedFrom ??= current.runId
      handedOn.set(current.runId, current)
      current = next
    }
    return current
  }

  const finished = (run: RunRecord): RunWaitReply => {
    const text = replyOf(run)
    const cut = text !== undefined && text.length > request.resultMaxChars
    return {
      status: 'finished',
      run: runView(run),
      ...(continuedFrom ? { continuedFrom } : {}),
      ...(text !== undefined ? { resultText: cut ? `${text.slice(0, request.resultMaxChars)}…` : text } : {}),
      ...(cut ? { resultChars: text!.length } : {}),
      ...after(run)
    }
  }

  /** What comes of the work of `run` after it ended (`workAfter`), and of the runs that handed it on. */
  const after = (run: RunRecord): Pick<RunWaitReply, 'more' | 'nextRunIds'> => {
    const { later, more } = workAfter(engine, [run, ...handedOn.values()])
    return { more, ...(later.length ? { nextRunIds: later.slice(-NEXT_RUNS_MAX).map((next) => next.runId) } : {}) }
  }

  /** What `run` replied: as kept with it, else as its thread shows it for a turn the thread went on with by itself, whichever run carried that on. */
  const replyOf = (run: RunRecord): string | undefined => {
    const kept = readRunResultText(engine.store, threadId, run.runId)
    if (kept !== undefined || !deps.reply) return kept
    const wentOn = runLineageIds(engine, run).some((id) => { const from = engine.getRun(id); return from !== null && goesOnByItself(from) })
    return wentOn ? deps.reply(threadId, run.runId) : undefined
  }

  /** Where the thread stands now; undefined while the wait goes on. */
  const look = (final: boolean): RunWaitReply | undefined => {
    let run: RunRecord | null = null
    if (target) run = engine.getRun(target)
    else {
      run = engine.getActiveRun(threadId) ?? engine.store.getPausedRun(threadId) ?? engine.store.listQueuedRuns(threadId)[0] ?? null
      if (run && run.status !== 'queued') target = run.runId
    }
    if (run) run = followed(run)
    if (run && target) target = run.runId
    if (run && TERMINAL_RUN_STATUSES.has(run.status)) return finished(run)
    const requests = deps.waitingOnPerson(threadId)
    const ancestors = run?.outcome?.continuationOf && (final || requests > 0)
      ? { ancestorRunIds: runLineageIds(engine, run).slice(1) }
      : {}
    if (run && requests > 0) return { status: 'needs_input', run: runView(run), ...ancestors, needsInput: { requests }, ...(continuedFrom ? { continuedFrom } : {}) }
    if (!run) {
      const queued = deps.queued(threadId)
      if (queued === 0) {
        const last = engine.store.latestRun(threadId)
        return { status: 'idle', ...(requests > 0 ? { needsInput: { requests } } : {}), more: nextTurnComes(engine.store, threadId), ...(last ? { lastRun: runView(last) } : {}) }
      }
      return final ? { status: 'timeout', pending: 'queued_message' } : undefined
    }
    if (!final) return undefined
    return { status: 'timeout', run: runView(run), ...ancestors, ...(run.status === 'queued' ? { pending: 'preparing' as const } : {}), ...(continuedFrom ? { continuedFrom } : {}) }
  }

  return waitUntil<RunWaitReply>({
    look: () => look(false),
    // The last look always answers.
    last: () => look(true)!,
    // A run's status is an event; a question or approval is not, so it is looked for on a short interval.
    subscribe: (again) => engine.store.onEvent((event) => {
      if (event.threadId === threadId && event.type === 'run.status') again()
    }),
    pollMs: deps.pollMs ?? 500,
    timeoutMs,
    signal: request.signal
  })
}

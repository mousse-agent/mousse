import type { Starter } from '../../shared/access'
import { parseQualifiedId } from '../../shared/threadRef'
import type { RunWaitReply } from '../run/runWait'
import { jobStopCauseOf, type BotJobStopCause } from '../../shared/bots/personal/jobs'
import { DEFAULT_IDLE_MS, DEFAULT_MAX_RETRY_MS, DEFAULT_RETRY_MS, DEFAULT_SLICE_MS, REMOTE_READ_ENDS, REMOTE_THREAD_GONE, type RemoteWakeReads } from './remoteWakeThreads'

/** A piece of work a bot handed to a thread on another computer: the run there that does it, and who asked for it. */
export interface RemoteWork {
  jobId: string
  /** The thread's qualified id. */
  threadId: string
  runId: string
  /** The run the work began with, when `runId` is a later one its thread went on with: what still comes is asked from it. */
  firstRunId?: string
  starter: Starter
  /** From before Mousse followed such runs: only a few of a computer's are read at once (`OLDER_AT_ONCE`). */
  older?: true
}

/** How that run ended there; `gone`: its thread is no longer there. */
export interface RemoteWorkEnd {
  status: 'done' | 'failed' | 'stopped' | 'gone'
  result?: string
  stoppedBy?: BotJobStopCause
  /** The run that ended for it, when a pause or restart had handed the work's run on. */
  endedRunId?: string
  /** Whether the work there goes on by itself after this run and `nextRunIds` (`RunWaitReply.more`); undefined when that computer can't say. */
  more?: boolean
  /** The runs it went on with after this one so far, oldest first. */
  nextRunIds?: string[]
  /** When that computer was asked (epoch ms): what happened here since may be newer than its answer. */
  askedAt?: number
}

/** Most older work of one computer read at once. */
const OLDER_AT_ONCE = 2

export interface RemoteWorkRunsDeps {
  /** The routed reads; undefined while this computer is not connected to its other computers. */
  reads(): RemoteWakeReads | undefined
  computer(node: string, remoteThreadId: string): string | undefined
  /** The work still open with run `runId`, as it stands now; undefined ends its loop. */
  open(jobId: string, runId: string): RemoteWork | undefined
  /** `again`: the answer is older than what the bot knows, so that computer is asked again. */
  ended(work: RemoteWork, end: RemoteWorkEnd): 'again' | void
  now?(): number
  retryMs?: number
  maxRetryMs?: number
  idleMs?: number
}

/**
 * Follows the runs of bots' work on other computers to their end, one long read per run, so the end reaches the bot as a
 * thread's end here does, and goes on with the runs its subagents there start (`RemoteWorkEnd.nextRunIds`). Apart from
 * `RemoteWakeThreads`, which follows a thread for the wakes that wait on it: work waits for one run, which may stand behind another. A computer that does not answer is asked again, backing off; one that
 * refuses this computer is not asked again until Mousse restarts or the work gets a new run.
 */
export class RemoteWorkRuns {
  private readonly loops = new Map<string, { controller: AbortController; older?: string }>()
  private readonly refused = new Set<string>()

  constructor(private readonly deps: RemoteWorkRunsDeps) {}

  /** Follows each of `work` that nothing follows yet. */
  follow(work: readonly RemoteWork[]): void {
    for (const item of work) {
      const key = `${item.jobId}:${item.runId}`
      if (this.loops.has(key) || this.refused.has(key)) continue
      const older = item.older && parseQualifiedId(item.threadId)?.node
      if (older && [...this.loops.values()].filter((loop) => loop.older === older).length >= OLDER_AT_ONCE) continue
      const controller = new AbortController()
      this.loops.set(key, { controller, ...(older ? { older } : {}) })
      void this.run(key, item, controller.signal)
        .catch((error: unknown) => console.warn('a bot\'s work on another computer stopped being followed', { threadId: item.threadId, error: error instanceof Error ? error.message : String(error) }))
        .finally(() => { this.loops.delete(key) })
    }
  }

  stop(): void {
    for (const { controller } of this.loops.values()) controller.abort()
  }

  /** The work followed now (tests). */
  following(): string[] {
    return [...this.loops.keys()]
  }

  private async run(key: string, first: RemoteWork, signal: AbortSignal): Promise<void> {
    const ref = parseQualifiedId(first.threadId)
    if (!ref) return
    let failures = 0
    const backOff = () => pause(Math.min((this.deps.retryMs ?? DEFAULT_RETRY_MS) * 2 ** failures++, this.deps.maxRetryMs ?? DEFAULT_MAX_RETRY_MS), signal)
    while (!signal.aborted) {
      // Asked at every round: the work may have ended, moved on to another run, or be another person's by now.
      const work = this.deps.open(first.jobId, first.runId)
      if (!work) return
      const reads = this.deps.reads()
      if (!reads) {
        await backOff()
        continue
      }
      let reply: RunWaitReply
      // What the work's first run says comes after it: a later turn may be other people's work too.
      let fromFirst: RunWaitReply | undefined
      const askedAt = (this.deps.now ?? Date.now)()
      try {
        const at = { node: ref.node, remoteThreadId: ref.id, computer: this.deps.computer(ref.node, ref.id) ?? 'that computer', starter: work.starter }
        reply = await reads.follow(at, { runId: work.runId, timeoutMs: DEFAULT_SLICE_MS, signal })
        if (reply.status === 'finished' && work.firstRunId) fromFirst = await reads.follow(at, { runId: work.firstRunId, timeoutMs: DEFAULT_SLICE_MS, signal })
      } catch (error) {
        if (signal.aborted) return
        const code = String((error as { code?: unknown } | null)?.code)
        if (REMOTE_THREAD_GONE.has(code)) return void this.deps.ended(work, { status: 'gone' })
        if (REMOTE_READ_ENDS.has(code)) {
          this.refused.add(key)
          return
        }
        await backOff()
        continue
      }
      failures = 0
      if (signal.aborted) return
      // Only this run's end, or the end of the one a pause or restart handed it on to, is the work's.
      if (reply.status === 'finished' && reply.run && (!fromFirst || fromFirst.status === 'finished') && (reply.run.runId === work.runId || reply.continuedFrom === work.runId)) {
        const { status } = reply.run
        const text = (value: unknown) => typeof value === 'string' ? value : undefined
        const stoppedBy = jobStopCauseOf({ status, outcome: { interruptedBy: text(reply.run.interruptedBy), restartCause: text(reply.run.restartCause) } })
        const { more, nextRunIds: runs = [] } = fromFirst ?? reply
        const nextRunIds = runs.slice(Math.max(runs.indexOf(work.runId), runs.indexOf(reply.run.runId)) + 1)
        const again = this.deps.ended(work, { askedAt, status: status === 'completed' ? 'done' : status === 'failed' ? 'failed' : 'stopped', ...(reply.resultText?.trim() ? { result: reply.resultText } : {}), ...(stoppedBy ? { stoppedBy } : {}), ...(reply.run.runId !== work.runId ? { endedRunId: reply.run.runId } : {}),
          ...(more !== undefined ? { more } : {}), ...(nextRunIds.length ? { nextRunIds } : {}) })
        // Its next run is followed as the work's own (`follow`). Until there is one, this run is looked at again.
        if (again !== 'again' && (!more || nextRunIds.length)) return
      }
      // More comes there, it waits on a person there, or the answer was about something else: read again after a while, never in a tight loop.
      await pause(this.deps.idleMs ?? DEFAULT_IDLE_MS, signal)
    }
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    timer.unref?.()
    signal.addEventListener('abort', done, { once: true })
  })
}

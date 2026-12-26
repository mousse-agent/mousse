import type { ListsMarks } from '../../../shared/bridge/liveLists'
import type { Thread, ThreadActivityState } from '../../../shared/types'

/** What the marks read of the profile. */
export interface TurnMarksServices {
  orchestrator: {
    isScheduledTurn(threadId: string): boolean
    stoppedByPerson(threadId: string): boolean
    waitSupervised(threadId: string, secretWaiting?: boolean): boolean
  }
  secretRequests?: { waiting(threadId: string): boolean; openCount?(threadId: string): number } | null
}

function read(check: () => boolean): boolean {
  try {
    return check() === true
  } catch {
    // A profile that cannot say leaves the thread unmarked: its status is announced as an older computer's is.
    return false
  }
}

/** The marks of the threads of one lists source. */
export class TurnMarks {
  /** Threads whose last turn was a scheduled occurrence's. */
  private readonly scheduled = new Set<string>()
  /** Threads whose last work finished. */
  private readonly finished = new Set<string>()

  /**
   * At each `activity` event of the profile's runtimes. Whether a turn is a scheduled occurrence's is known only while
   * it runs, and the lists are read a moment after its end, so it is noted here. A turn that is not one clears it. A
   * thread shown in a window here is seen as it finishes: the lists read it as idle, so that it finished is noted too.
   */
  note(services: TurnMarksServices, payload: unknown): void {
    const { threadId, state } = (payload ?? {}) as { threadId?: unknown; state?: unknown }
    if (typeof threadId !== 'string') return
    if (state === 'completed') this.finished.add(threadId)
    else if (state !== 'idle') this.finished.delete(threadId)
    if (read(() => services.orchestrator.isScheduledTurn(threadId))) this.scheduled.add(threadId)
    else if (state === 'processing') this.scheduled.delete(threadId)
  }

  /** The marks of `threads` in the states the lists give them, by thread id; threads without any are left out. */
  of(
    services: TurnMarksServices,
    threads: readonly Pick<Thread, 'id'>[],
    activity: Record<string, ThreadActivityState>
  ): Record<string, ListsMarks> {
    const out: Record<string, ListsMarks> = {}
    for (const { id } of threads) {
      const state = activity[id] ?? 'idle'
      const marks: ListsMarks = {
        ...(this.scheduled.has(id) ? { scheduled: true as const } : {}),
        ...(state === 'idle' && read(() => services.orchestrator.stoppedByPerson(id))
          ? { stoppedByPerson: true as const }
          : {}),
        ...(state === 'idle' && this.finished.has(id) ? { finished: true as const } : {}),
        ...(state === 'awaiting_input' &&
        read(() =>
          services.orchestrator.waitSupervised(
            id,
            read(() => services.secretRequests?.waiting(id) === true)
          )
        )
          ? { supervised: true as const }
          : {})
      }
      if (Object.keys(marks).length) out[id] = marks
    }
    return out
  }
}

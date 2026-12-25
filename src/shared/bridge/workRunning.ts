/**
 * Removing a device (`netEngine.remove`, `bridge.revoke`) while threads it started still run here.
 * They stop with it. The caller asks first (`running`): `ask`, refuse with `work_running` and change nothing, so a person
 * can choose; or the person's yes, which names the threads it was asked about (`RunningWork.runs`) and is asked again
 * when another one runs by then. Without `running` nothing is asked.
 */
export type Running = 'ask' | RunningAnswer
export interface RunningAnswer {
  /** `RunningWork.runs` of the question this answers. */
  runs: string
}
export const isRunning = (value: unknown): value is Running =>
  value === 'ask' || typeof ((value ?? {}) as Partial<RunningAnswer>).runs === 'string'

export const WORK_RUNNING = 'work_running'

/** What the refusal says of them. */
export interface RunningWork {
  /** How many threads the device started; what they started themselves is part of them. */
  count: number
  /** Which ones, for the answer alone. */
  runs: string
  /** The only one's title (never to another computer). */
  name?: string
}

/** The threads a refused change would leave running, or undefined for any other failure. */
export function runningWorkOf(error: unknown): RunningWork | undefined {
  const { code, details } = (error ?? {}) as { code?: unknown; details?: Record<string, unknown> }
  if (code !== WORK_RUNNING || typeof details?.count !== 'number' || typeof details.runs !== 'string')
    return undefined
  return {
    count: details.count,
    runs: details.runs,
    ...(typeof details.name === 'string' && details.name ? { name: details.name } : {})
  }
}

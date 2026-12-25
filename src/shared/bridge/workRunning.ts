/**
 * Lowering what a device may do here (`bridge.policy`, `devices.policy`, `devices.block`) or removing it
 * (`netEngine.remove`, `bridge.revoke`, `devices.remove`) while threads it started still run here with more than that.
 * The caller says what becomes of them (`running`): `ask`, refuse with `work_running` and change nothing, so a person
 * can choose; or the person's answer, which names the threads it was asked about (`RunningWork.runs`) and is asked
 * again when another one runs by then. Without `running` the change is made, and what the device has
 * running stops when it may no longer work here.
 */
export type Running = 'ask' | RunningAnswer
export interface RunningAnswer {
  /** `finish`: they end in the access they began with. `stop`: they stop. A block stops them always: it takes no `finish`. */
  then: 'finish' | 'stop'
  /** `RunningWork.runs` of the question this answers. */
  runs: string
}
export const isRunning = (value: unknown): value is Running => {
  if (value === 'ask') return true
  const { then, runs } = (value ?? {}) as Partial<RunningAnswer>
  return (then === 'finish' || then === 'stop') && typeof runs === 'string'
}
export const letsFinish = (running: Running | undefined): boolean =>
  typeof running === 'object' && running.then === 'finish'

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

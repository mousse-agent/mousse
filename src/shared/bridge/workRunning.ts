/**
 * Lowering what a device may do here (`bridge.policy`, `devices.policy`, `devices.block`) while turns it started still
 * run here with more than that. The caller says which it wants (`running`): `ask`, refuse with `work_running` and
 * change nothing, so a person can choose; `finish`, save it and let those turns end in the access they began with;
 * `stop`, save it and stop them. A block ends them always, so it takes no `finish`. Without `running` the change is
 * saved and only a block stops anything.
 */
export type RunningChoice = 'ask' | 'finish' | 'stop'
export const isRunningChoice = (value: unknown): value is RunningChoice =>
  value === 'ask' || value === 'finish' || value === 'stop'

export const WORK_RUNNING = 'work_running'

/** What the refusal says of them: how many threads, and the only one's title (never to another computer). */
export interface RunningWork {
  count: number
  name?: string
}

/** The turns a refused change would leave running, or undefined for any other failure. */
export function runningWorkOf(error: unknown): RunningWork | undefined {
  const { code, details } = (error ?? {}) as {
    code?: unknown
    details?: { count?: unknown; name?: unknown }
  }
  if (code !== WORK_RUNNING || typeof details?.count !== 'number') return undefined
  return {
    count: details.count,
    ...(typeof details.name === 'string' && details.name ? { name: details.name } : {})
  }
}

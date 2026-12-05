import { AsyncLocalStorage } from 'node:async_hooks'
import { logInfo } from '../log/diag'

/**
 * Where a thread's delete spends its time, in a development build (`npm run dev`) or with `MOUSSE_DELETE_TIMING=1`:
 * each step is timed (`performance.now()`) and one line is logged when the request answers, as
 * `[info:delete] threads.delete answered in 412 ms {"admission":0,"trash":180,…}`; the purge that follows in the
 * background logs its own line. Steps of the same name add up. Measurements only: nothing reads them back.
 */

type Steps = Map<string, number>
const current = new AsyncLocalStorage<Steps>()

function enabled(): boolean {
  const flag = process.env.MOUSSE_DELETE_TIMING
  if (flag === '0') return false
  return flag === '1' || process.env.MOUSSE_DEV_MANAGED_DAEMON === '1' || process.env.MOUSSE_DEV_MANAGED_DAEMON === 'true'
}

/** Times `work` as one delete (or purge) and logs its steps when it ends, whether it answered or threw. */
export async function timedDelete<T>(label: string, work: () => Promise<T>): Promise<T> {
  if (!enabled()) return work()
  const steps: Steps = new Map()
  const startedAt = performance.now()
  let outcome = 'answered'
  try {
    return await current.run(steps, work)
  } catch (error) {
    outcome = `refused (${error instanceof Error && 'code' in error ? String(error.code) : 'error'})`
    throw error
  } finally {
    logInfo('delete', `${label} ${outcome} in ${Math.round(performance.now() - startedAt)} ms ${JSON.stringify(Object.fromEntries(steps))}`)
  }
}

/** Times one step of the delete being timed; outside one it only runs the step. */
export async function deleteStep<T>(name: string, step: () => T | Promise<T>): Promise<T> {
  const steps = current.getStore()
  if (!steps) return step()
  const startedAt = performance.now()
  try {
    return await step()
  } finally {
    steps.set(name, (steps.get(name) ?? 0) + Math.round(performance.now() - startedAt))
  }
}

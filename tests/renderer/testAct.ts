import { AsyncLocalStorage } from 'node:async_hooks'
import { act as reactAct } from 'react'
import { aroundEach } from 'vitest'

/** The test that runs: whether it is over, and its steps that have not ended. */
const running = new AsyncLocalStorage<{ over: boolean; steps: Set<Promise<unknown>> }>()
// The real one: a test may leave fake timers behind.
const setTimer = globalThis.setTimeout

aroundEach(async (run) => {
  const test = { over: false, steps: new Set<Promise<unknown>>() }
  try {
    await running.run(test, run)
  } finally {
    test.over = true
    await Promise.race([Promise.allSettled(test.steps), new Promise((resolve) => setTimer(resolve, 1_000))])
  }
})

/**
 * React's `act`, for files whose tests share one page. A test that ran out of time is not stopped: it goes on beside the
 * next one. Two `act`s that overlap leave React holding back every later render, so all tests after it fail too. Here the
 * next test starts once the last step of such a test has ended, and its further steps wait for ever.
 */
export const act = ((step: () => unknown) => {
  const test = running.getStore()
  if (test?.over) return new Promise(() => undefined)
  let async = false
  const result = reactAct((() => {
    const made = step()
    async = typeof (made as PromiseLike<unknown> | undefined)?.then === 'function'
    return made
  }) as () => Promise<unknown>)
  if (!async || !test) return result
  const ended = new Promise((resolve, reject) => { result.then(resolve, reject) })
  test.steps.add(ended)
  return ended
}) as typeof reactAct

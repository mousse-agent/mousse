// How a run ends: whatever ends it, its work stops first, then everything it started is taken down in bounded time, and
// what could not be taken down is said.
import { cancellable, checkCancelled, Failed, Missing, within } from './lib.mjs'

/**
 * Runs `work` until it is done, fails, takes longer than `longest`, or `ending` is aborted with a reason. Then no part of
 * it can start anything more. Once it has settled, `afterFailure` may look at what is left, and every part of `cleanUp`
 * runs, each on its own and for at most `limit`. Gives the `error` that ended it, if any, and the `trouble` of taking it down.
 */
export async function session({ ending = new AbortController(), work, longest, settle = 60_000, afterFailure, cleanUp, limit = 60_000 }) {
  const { signal } = ending
  const timer = setTimeout(() => ending.abort(new Failed(`the run took longer than ${Math.round(longest / 60_000)} minutes`)), longest)
  const cut = new Promise((resolve) => signal.addEventListener('abort', resolve))
  const going = cancellable(signal, async () => {
    checkCancelled()
    await work()
  })
  let error
  try {
    await Promise.race([going, cut])
    signal.throwIfAborted()
  } catch (thrown) {
    // The first reason counts, not what the cut-off work said about it.
    error = signal.aborted ? signal.reason : thrown
  }
  clearTimeout(timer)
  ending.abort(error ?? new Failed('the run is over'))

  const trouble = []
  const settled = going.then(() => true, () => true)
  if (!(await within(settled, settle))) trouble.push('a step went on after the run had ended')
  if (error && afterFailure) await within(Promise.resolve().then(afterFailure).catch(() => {}), 20_000)
  await Promise.all(
    Object.entries(cleanUp).map(async ([name, act]) => {
      const problem = await within(Promise.resolve().then(act).then(() => '', (failed) => failed.message), limit)
      if (problem !== '') trouble.push(`${name}: ${problem ?? `did not stop within ${limit / 1000} s`}`)
    })
  )
  return { error, trouble }
}

/**
 * What the report says of a run. Only one that held every check, in which the apps met every requirement (`unmet` is
 * empty) and that took everything down has passed. What ended a run early, or a fault that nothing noticed, comes first:
 * then `unmet` is not the reason, and may not be all.
 */
export function outcome({ error, trouble, fault, unmet = [] }) {
  let result = 'passed'
  let problem = null
  if (error) [result, problem] = [error instanceof Missing ? 'not run' : 'failed', error.message]
  else if (fault) [result, problem] = ['failed', `nothing noticed the fault: ${fault}`]
  else if (unmet.length) [result, problem] = ['failed', `the scenario ran to its end, and the apps do not meet what they should in ${unmet.length} ${unmet.length === 1 ? 'case' : 'cases'} (see "unmet")`]
  if (trouble.length) [result, problem] = ['failed', `${problem ?? 'every check held'}; and not everything was taken down: ${trouble.join('; ')}`]
  return { result, problem, cleanedUp: trouble.length ? trouble : true }
}

/** The report in a few lines, for whoever ran it. */
export function summary({ result, problem, seconds, server, messages, arrived, unmet = [] }) {
  const lines = [result === 'passed' ? `PASSED in ${seconds} s: ${messages} messages, each once, in order, under its sender` : `${result.toUpperCase()}: ${problem}`]
  if (result === 'passed' && server === 'managed') lines.push("The phone app only signed in and found the Group. Jo's messages went through a native client, not through an app.")
  // Only the scenario of interrupted sends counts what arrived, and only at its end.
  if (result !== 'passed' && typeof arrived === 'number') lines.push(`${messages} messages were written, and ${arrived} arrived.`)
  for (const { device, requirement, message, seen, issue } of unmet) lines.push(`NOT MET by the ${device}: ${requirement}.`, `  ${message}: ${seen}.`, `  ${issue}`)
  if (unmet.length && typeof arrived !== 'number') lines.push('The run ended early, so there may be more that is not met.')
  return lines
}

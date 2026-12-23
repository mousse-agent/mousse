import { AsyncLocalStorage } from 'node:async_hooks'
import { logMeasurement } from '../log/diag'
import { SpacedLines } from '../log/spacedLines'
import { mainThreadHeldMs } from './mainThreadHeld'

/**
 * What a slow call to another computer waited for, as one line in the service log of the computer that made it
 * (`logs/daemon.log` in Mousse's home) once the call took `SLOW_REMOTE_CALL_MS` or more:
 *
 * `[remote-call] {"to":"nod_…","method":"orchestrator.send","threadId":…,"ms":…,"outcome":"ok","waits":{"versions":…,"placeHere":…},"heldMs":…}`
 *
 * `outcome` is `ok` or the error's code. `waits` names each wait on this computer that kept the call from going on, with
 * its milliseconds (`RemoteCallWait`); the rest of `ms` is the request's way there and back and the other computer's
 * work. A wait can hold another (a place waited for while the versions are read counts in both), so they may add up to
 * more than `ms`. `heldMs` is a lower bound on how long the service's main thread was held meanwhile
 * (`mainThreadHeld.ts`). A line has ids, method names and times, never what a call carries.
 *
 * A call that is long by design (`long`: a push, a wait for a run) is logged for its waits alone. Lines for the same
 * method and computer come at most once every `EVERY_MS` (for a write, per thread or bot), since slow reads come in
 * bursts; `unlogged` says how many were left out since the last. Nothing waits for any of this and nothing reads it back.
 */

export const SLOW_REMOTE_CALL_MS = 2_000
const EVERY_MS = 10_000

export type RemoteCallWait =
  /** For a computer that is still connecting. */
  | 'connect'
  /** For what the other computer's version can do (`net.info`), asked once per connection. */
  | 'versions'
  /** For the message sent before it to the same thread to be answered. */
  | 'order'
  /** For one of the places for large reads. */
  | 'largeRead'
  /** For its files or large values to arrive there. */
  | 'upload'
  /** Before asking again after the other computer said it was busy. */
  | 'busy'
  /** For a lost connection to come back. */
  | 'reconnect'
  /** For a stream place on the connection, all taken on this computer. */
  | 'placeHere'
  /** For a stream place on the connection, refused by the other computer. */
  | 'placeThere'

export interface RemoteCall {
  /** The other computer's id. */
  to: string
  method: string
  threadId?: unknown
  botId?: unknown
  write?: boolean
  /** It takes long by design: only its waits say it was slow. */
  long?: boolean
}

const calls = new AsyncLocalStorage<Map<RemoteCallWait, number>>()
const lines = new SpacedLines(EVERY_MS)

/** Runs one call to another computer and logs it when it was slow. */
export async function timeRemoteCall<T>(call: RemoteCall, work: () => Promise<T>): Promise<T> {
  const waits = new Map<RemoteCallWait, number>()
  const start = performance.now()
  const held = mainThreadHeldMs(start)
  let outcome = 'ok'
  try {
    return await calls.run(waits, work)
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code
    outcome = typeof code === 'string' ? code : 'error'
    throw error
  } finally {
    logSlow(call, waits, start, held, outcome)
  }
}

/**
 * The call this runs in, if any, waits for `name` from now (or since `agoMs`) until the returned function is first
 * called. A wait that is never ended is not counted.
 */
export function remoteCallWait(name: RemoteCallWait, agoMs = 0): () => void {
  const waits = calls.getStore()
  if (!waits) return () => undefined
  const start = performance.now() - agoMs
  let ended = false
  return () => {
    if (ended) return
    ended = true
    waits.set(name, (waits.get(name) ?? 0) + performance.now() - start)
  }
}

/** Runs `wait` and counts the time until it settles as a wait of the call this runs in, if any. */
export async function remoteCallWaiting<T>(name: RemoteCallWait, wait: () => Promise<T>): Promise<T> {
  const end = remoteCallWait(name)
  try {
    return await wait()
  } finally {
    end()
  }
}

/** @internal Forgets which calls were logged, for tests. */
export function resetRemoteCallLog(): void {
  lines.clear()
}

function logSlow(call: RemoteCall, waits: Map<RemoteCallWait, number>, start: number, heldAt: number | undefined, outcome: string): void {
  const now = performance.now()
  const ms = now - start
  let waited = 0
  for (const wait of waits.values()) waited += wait
  if ((call.long ? waited : ms) < SLOW_REMOTE_CALL_MS) return
  const about = {
    ...(typeof call.threadId === 'string' ? { threadId: call.threadId } : {}),
    ...(typeof call.botId === 'string' ? { botId: call.botId } : {})
  }
  const unlogged = lines.take([call.to, call.method, ...(call.write ? Object.values(about) : [])].join('\n'), now)
  if (unlogged === undefined) return
  const held = mainThreadHeldMs(now)
  const line = {
    to: call.to,
    method: call.method,
    ...about,
    ms: Math.round(ms),
    outcome,
    waits: Object.fromEntries([...waits].map(([name, wait]) => [name, Math.round(wait)]).filter(([, wait]) => wait)),
    ...(held !== undefined && heldAt !== undefined ? { heldMs: Math.round(Math.max(0, held - heldAt)) } : {}),
    ...(unlogged ? { unlogged } : {})
  }
  try {
    logMeasurement(`[remote-call] ${JSON.stringify(line)}`)
  } catch {
    // A log that cannot be written never fails a call.
  }
}

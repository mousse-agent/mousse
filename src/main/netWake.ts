import { networkInterfaces } from 'node:os'
import { powerMonitor } from 'electron'

/** Resume, unlock and a network change this close together send one check. */
export const NET_WAKE_SETTLE_MS = 1_500
/** How often the network's addresses are compared (Electron's main process has no change event for them). */
const NETWORK_POLL_MS = 10_000

/** The addresses this computer has now, as one string: a change means the network changed. */
export function networkSignature(): string {
  const rows: string[] = []
  for (const [name, entries] of Object.entries(networkInterfaces()))
    for (const entry of entries ?? []) if (!entry.internal) rows.push(`${name}|${entry.address}`)
  return rows.sort().join(',')
}

/**
 * Links to other computers can die on their side while this one sleeps, and look up here until the next call. On
 * resume, unlock or a network change, the service checks each computer that looks online (`netEngine.wake`), so a
 * thread there catches up without the person sending anything first.
 */
export function attachNetWake(
  request: () => ((method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>) | undefined,
  options: { settleMs?: number; pollMs?: number; signature?: () => string } = {}
): () => void {
  const settleMs = options.settleMs ?? NET_WAKE_SETTLE_MS
  const signature = options.signature ?? networkSignature
  let timer: ReturnType<typeof setTimeout> | undefined
  const fire = (): void => {
    timer = undefined
    const send = request()
    if (send) void send('netEngine.wake', {}, 10_000).catch(() => undefined)
  }
  const trigger = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(fire, settleMs)
  }
  let seen = signature()
  const poll = setInterval(() => {
    const now = signature()
    if (now === seen) return
    seen = now
    trigger()
  }, options.pollMs ?? NETWORK_POLL_MS)
  poll.unref?.()
  powerMonitor.on('resume', trigger)
  powerMonitor.on('unlock-screen', trigger)
  return () => {
    if (timer) clearTimeout(timer)
    clearInterval(poll)
    powerMonitor.off('resume', trigger)
    powerMonitor.off('unlock-screen', trigger)
  }
}

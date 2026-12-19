import { EventEmitter } from 'node:events'
import { statSync } from 'node:fs'
import { basename, resolve } from 'node:path'

/** Google's CLI under the names it ships with: `agy` installed, `antigravity` in its download. */
const AGY_NAME = /^(agy|antigravity)(\.exe)?$/i

export function manualAntigravityBinary(path: string): string {
  const binary = resolve(path)
  if (!AGY_NAME.test(basename(binary))) throw new Error("Select Google's agy executable.")
  try {
    if (statSync(binary).isFile()) return binary
  } catch { /* reported below */ }
  throw new Error(`Mousse cannot find ${binary}.`)
}

/** Installs running right now, keyed by installation: a shared installation downloads once. */
const activeInstalls = new Map<string, { abort: AbortController; progress?: string }>()

export type AntigravityInstallEvent = { type: 'started' | 'finished' } | { type: 'progress'; message: string }
const installEvents = new EventEmitter()
// One listener per live profile of the installation; there is no fixed limit.
installEvents.setMaxListeners(0)

/**
 * Hears about installs into this installation, whichever profile started them: every profile
 * shares the download, so each one tells its own clients. Returns the unsubscribe.
 */
export function onAntigravityInstallEvent(installationHome: string, listener: (event: AntigravityInstallEvent) => void): () => void {
  const key = resolve(installationHome)
  installEvents.on(key, listener)
  return () => { installEvents.off(key, listener) }
}

function announce(key: string, event: AntigravityInstallEvent): void {
  for (const listener of installEvents.listeners(key)) {
    try { (listener as (event: AntigravityInstallEvent) => void)(event) } catch { /* a listener must not break the install */ }
  }
}

/** Whether an install into this installation is running, with its latest progress line. */
export function antigravityInstallState(installationHome: string): { installing: boolean; progress?: string } {
  const active = activeInstalls.get(resolve(installationHome))
  return active ? { installing: true, ...(active.progress ? { progress: active.progress } : {}) } : { installing: false }
}

/** Stops the install running in this installation, whichever profile started it; false when none runs. */
export function cancelAntigravityInstall(installationHome: string): boolean {
  const active = activeInstalls.get(resolve(installationHome))
  if (!active) return false
  active.abort.abort(new DOMException('Antigravity install cancelled', 'AbortError'))
  return true
}

/** Install progress: a line, the fraction done, and the bytes received of the download's size. */
export type AntigravityInstallProgress = (message: string, fraction?: number, bytes?: { receivedBytes: number; totalBytes: number }) => void

/**
 * Runs `work`, an install into this installation, as the one install every profile sees: one runs
 * per installation (a second caller is rejected), every profile hears it start, progress and end,
 * and any profile may cancel it.
 */
export async function runSharedAntigravityInstall<T>(installationHome: string, signal: AbortSignal | undefined, progress: AntigravityInstallProgress | undefined,
  work: (signal: AbortSignal, progress: AntigravityInstallProgress) => Promise<T>): Promise<T> {
  const key = resolve(installationHome)
  if (activeInstalls.has(key)) throw new Error('Antigravity is already being installed')
  const active: { abort: AbortController; progress?: string } = { abort: new AbortController() }
  activeInstalls.set(key, active)
  announce(key, { type: 'started' })
  const forward = () => active.abort.abort(signal?.reason)
  if (signal?.aborted) forward()
  else signal?.addEventListener('abort', forward, { once: true })
  try {
    return await work(active.abort.signal, (message, fraction, bytes) => {
      active.progress = message
      progress?.(message, fraction, bytes)
      announce(key, { type: 'progress', message })
    })
  } finally {
    signal?.removeEventListener('abort', forward)
    activeInstalls.delete(key)
    announce(key, { type: 'finished' })
  }
}

import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  cleanDetail,
  isFinishedPhase,
  remoteUpdateLimits,
  type RemoteUpdateError,
  type RemoteUpdateJob,
  type RemoteUpdateLimits,
  type RemoteUpdatePhase,
  type RemoteUpdateStatus,
  type RemoteUpdateStep
} from '../../shared/remoteUpdates'

/** The computer asking, as the Net method saw it. */
export interface UpdateRequester {
  node: string
  name: string
  /** Asked again right before installing: the requester still has Full control here and is not blocked. */
  stillAllowed(): boolean
  /** This computer itself (Update everywhere): it installs as soon as asked, with no countdown toast. */
  local?: boolean
}

interface Job extends RemoteUpdateJob {
  node: string
  rollout?: string
  expiresAt: number
  stillAllowed(): boolean
}

/** What the app's main process may report while it prepares a request. */
export type AppProgress =
  | { phase: 'preparing'; percent?: number; step?: RemoteUpdateStep }
  | { phase: 'ready' }
  | { phase: 'failed'; error: RemoteUpdateError; detail?: string }

export type BeginAnswer =
  /** Install now. */
  | { go: true }
  /** Not now: the countdown has not ended, or more turns run than were confirmed (`waiting`). Ask again later. */
  | { go: false; wait: true; job: RemoteUpdateJob }
  /** Never: the request is over (`job.error` says why). */
  | { go: false; wait: false; job: RemoteUpdateJob | null }

/**
 * Update requests from the user's other computers, for one Mousse home (#476). The service keeps the request; the
 * desktop app takes requests only while it holds a registration on its own connection (`attach`), so a computer whose
 * app is not running says it does not take them, and a request fails if the app goes. A service that can install
 * itself (a Linux install with no desktop app, `selfInstall/`) registers as the fallback: it takes requests whenever
 * no app is registered. One request at a time. Running turns are counted across every profile of the service.
 */
export class RemoteUpdates {
  private app: string | null = null
  private fallback: string | null = null
  private readonly listeners = new Set<() => void>()
  private job: Job | null = null
  private readonly now: () => number
  private readonly limits: RemoteUpdateLimits
  private readonly newId: () => string
  activeTurns: () => number = () => 0
  /** Tells the app to read the request again. */
  notify: () => void = () => undefined

  constructor(opts: { now?: () => number; limits?: RemoteUpdateLimits; newId?: () => string } = {}) {
    this.now = opts.now ?? Date.now
    this.limits = opts.limits ?? remoteUpdateLimits()
    this.newId = opts.newId ?? randomUUID
  }

  /** The desktop app is running and takes requests now. */
  accepts(): boolean {
    return this.app !== null
  }
  /** The service's own installer takes the requests now, the only one that puts a kept version back. */
  takesRollback(): boolean {
    return this.accepts() && this.app === this.fallback
  }

  // ------------------------------------------------------------------ the app on this computer

  /** The app takes requests until its connection closes (`detach`). */
  attach(connection: string): RemoteUpdateJob | null {
    this.app = connection
    return this.current()
  }

  /** This service installs requests itself while no desktop app is registered (`selfInstall/`). */
  attachFallback(connection: string): void {
    this.fallback = connection
    if (this.app === null) {
      this.app = connection
      this.changed()
    }
  }

  /** Whether `connection` installs the requests now. */
  installs(connection: string): boolean {
    return this.app === connection
  }

  /** Called on every change of the request (and of who installs it). */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * The app stopped taking requests: one under way fails, so it never installs without the app's countdown. The
   * service's own installer, when there is one, takes the next request.
   */
  detach(connection: string): void {
    if (connection === this.fallback) this.fallback = null
    if (this.app !== connection) return
    this.app = this.fallback
    const job = this.live()
    if (job && job.phase !== 'installing' && !isFinishedPhase(job.phase)) this.finish(job, 'failed', 'not_accepting')
    else this.changed()
  }

  /** The request, as the app shows it; null when there is none or it is over. */
  current(): RemoteUpdateJob | null {
    const job = this.live()
    return job && !isFinishedPhase(job.phase) ? this.view(job) : null
  }

  progress(connection: string, id: string, report: AppProgress): RemoteUpdateJob | null {
    const job = this.live()
    if (this.app !== connection || !job || job.id !== id || job.phase !== 'preparing' && job.phase !== 'ready') return this.current()
    if (report.phase === 'failed') this.finish(job, 'failed', report.error, report.detail)
    else if (report.phase === 'ready') this.set(job, { phase: 'ready', percent: 100, step: undefined })
    else {
      if (report.percent !== undefined && report.percent !== job.percent) job.percent = report.percent
      if (report.step !== undefined && report.step !== job.step) this.set(job, { step: report.step })
    }
    return this.current()
  }

  /** What the installer does now while the request is `installing` (installing, then restarting). */
  installStep(connection: string, id: string, step: RemoteUpdateStep): void {
    const job = this.live()
    if (this.app === connection && job?.id === id && job.phase === 'installing' && job.step !== step) this.set(job, { step })
  }

  /**
   * The countdown ended: install now? Not before `installAt`; not while more turns run than the asking computer
   * confirmed; never once the request is over, expired, or the asking computer lost Full control here.
   */
  begin(connection: string, id: string): BeginAnswer {
    const job = this.live()
    if (this.app !== connection || !job || job.id !== id) return { go: false, wait: false, job: job ? this.view(job) : null }
    if (job.phase !== 'countdown' && job.phase !== 'waiting') return { go: false, wait: false, job: this.view(job) }
    if (!this.allowed(job)) {
      this.finish(job, 'failed', 'forbidden')
      return { go: false, wait: false, job: this.view(job) }
    }
    if (this.now() < (job.installAt ?? 0)) return { go: false, wait: true, job: this.view(job) }
    if (this.turns() > (job.consentedTurns ?? 0)) {
      if (job.phase !== 'waiting') this.set(job, { phase: 'waiting' })
      return { go: false, wait: true, job: this.view(job) }
    }
    // Counted anew: an install ends with this service, so one still here after that long never happened.
    this.set(job, { phase: 'installing', expiresAt: this.now() + this.limits.returnMs })
    return { go: true }
  }

  /** The computer that asked for request `id`, while it is the request. */
  requester(id: string): string | undefined {
    const job = this.job
    return job?.id === id ? job.node : undefined
  }

  /**
   * After a restart: a request this service's own installer took, whose restart failed and put the previous version
   * back (the journal kept its id and the computer that asked). The asking computer then reads the reason with
   * `update.status` of the same request, as if the service had never stopped. Only into an empty hub, and only while
   * the request would still be alive.
   */
  restoreFailed(input: { id: string; node: string; version: string; detail: string; at: number; rollback?: boolean }): boolean {
    if (this.job || this.now() > input.at + this.limits.requestTtlMs) return false
    this.job = {
      id: input.id,
      version: input.version,
      from: '',
      node: input.node,
      ...(input.rollback ? { rollback: true as const } : {}),
      phase: 'failed',
      error: 'install_failed',
      ...(cleanDetail(input.detail) ? { detail: cleanDetail(input.detail) } : {}),
      expiresAt: input.at + this.limits.requestTtlMs,
      stillAllowed: () => false
    }
    this.changed()
    return true
  }

  /** Cancel on this computer (the countdown's Cancel), or the app could not install (`detail` says why). */
  cancelHere(id: string, error: RemoteUpdateError = 'cancelled', detail?: string): void {
    const job = this.live()
    if (job?.id === id && !isFinishedPhase(job.phase)) this.finish(job, error === 'cancelled' ? 'cancelled' : 'failed', error, detail)
  }

  // ------------------------------------------------------------------ the asking computer (`update.*`)

  /**
   * `update.prepare`: answers at once; the app downloads, and `update.status` shows how far. `rollback` asks for the
   * version this computer kept from before; only this service's own installer takes that (a desktop app has none).
   */
  prepare(from: UpdateRequester, version: string, rollout?: string, options: { rollback?: boolean } = {}): RemoteUpdateStatus {
    const rollback = options.rollback === true
    const running = this.live()
    if (running && !isFinishedPhase(running.phase)) {
      // The same ask again (a retry) gets the same request.
      if (running.node === from.node && running.version === version && running.rollout === rollout && !!running.rollback === rollback)
        return this.status(running.id)
      // Which version, so the asking computer can leave this update alone and follow it (`status`).
      return { ...this.refusal('busy', running.id), version: running.version }
    }
    if (!this.accepts()) return this.refusal('not_accepting')
    if (rollback && !this.takesRollback()) return this.refusal('version_unavailable')
    const job: Job = {
      id: this.newId(),
      version,
      from: from.name,
      node: from.node,
      ...(rollout ? { rollout } : {}),
      ...(from.local ? { local: true as const } : {}),
      ...(rollback ? { rollback: true as const } : {}),
      phase: 'preparing',
      expiresAt: this.now() + this.limits.requestTtlMs,
      stillAllowed: from.stillAllowed
    }
    this.job = job
    this.changed()
    return this.status(job.id)
  }

  /**
   * `update.status`: what changes, for a computer that knows the request: the one that asked, or one refused because of
   * it (`prepare`'s `busy`). Only the one that asked installs or cancels it.
   */
  status(id: string): RemoteUpdateStatus {
    const job = this.live()
    if (!job || job.id !== id) return this.refusal('unknown_job', id)
    return {
      job: job.id,
      phase: job.phase,
      runningTurns: this.turns(),
      ...(job.percent !== undefined && job.phase === 'preparing' ? { percent: job.percent } : {}),
      ...(job.step ? { step: job.step } : {}),
      ...(job.error ? { error: job.error } : {}),
      ...(job.detail ? { detail: job.detail } : {}),
      ...(job.installAt !== undefined ? { installAt: job.installAt } : {}),
      ...(job.phase === 'countdown' && job.installAt !== undefined
        ? { countdownRemainingMs: Math.max(0, job.installAt - this.now()) }
        : {})
    }
  }

  /**
   * `update.install`: the asking computer confirmed, having seen `consentedTurns` running. The countdown starts here;
   * the call's ledger saves the answer before it is sent, and the app stops the service only once the countdown ends.
   */
  install(node: string, id: string, consentedTurns: number): RemoteUpdateStatus {
    const job = this.live()
    if (!job || job.id !== id || job.node !== node) return this.refusal('unknown_job', id)
    // The service stops only when the countdown ends, long after this answer is saved and sent.
    if (job.phase === 'ready')
      this.set(job, { phase: 'countdown', installAt: this.now() + (job.local ? 0 : this.limits.countdownMs), consentedTurns })
    return this.status(id)
  }

  /** `update.cancel` from the asking computer; an install under way can't be taken back. */
  cancel(node: string, id: string): RemoteUpdateStatus {
    const job = this.live()
    if (!job || job.id !== id || job.node !== node) return this.refusal('unknown_job', id)
    if (job.phase !== 'installing' && !isFinishedPhase(job.phase)) this.finish(job, 'cancelled', 'cancelled')
    return this.status(id)
  }

  // ------------------------------------------------------------------ internals

  /** The request, after its time ran out if it did. */
  private live(): Job | null {
    const job = this.job
    if (job && !isFinishedPhase(job.phase) && this.now() > job.expiresAt)
      this.finish(job, 'failed', job.phase === 'installing' ? 'install_failed' : 'expired')
    return this.job
  }

  private allowed(job: Job): boolean {
    try {
      return job.stillAllowed()
    } catch {
      return false
    }
  }

  /** The turns running now in every profile of the service. */
  runningTurns(): number {
    return this.turns()
  }

  private turns(): number {
    try {
      return Math.max(0, this.activeTurns())
    } catch {
      return 0
    }
  }

  private refusal(error: RemoteUpdateError, job = ''): RemoteUpdateStatus {
    return { job, phase: 'failed', error, runningTurns: this.turns() }
  }

  private finish(job: Job, phase: Extract<RemoteUpdatePhase, 'failed' | 'cancelled'>, error: RemoteUpdateError, detail?: string): void {
    const reason = detail ? cleanDetail(detail) : ''
    this.set(job, { phase, error, step: undefined, ...(reason ? { detail: reason } : {}) })
  }

  private set(job: Job, patch: Partial<Job>): void {
    Object.assign(job, patch)
    for (const key of Object.keys(patch) as Array<keyof Job>) if (patch[key] === undefined) delete job[key]
    this.changed()
  }

  private changed(): void {
    this.notify()
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (error) {
        console.warn('An update listener failed:', error instanceof Error ? error.message : String(error))
      }
    }
  }

  private view(job: Job): RemoteUpdateJob {
    return {
      id: job.id,
      version: job.version,
      from: job.from,
      phase: job.phase,
      ...(job.percent !== undefined ? { percent: job.percent } : {}),
      ...(job.step ? { step: job.step } : {}),
      ...(job.error ? { error: job.error } : {}),
      ...(job.detail ? { detail: job.detail } : {}),
      ...(job.installAt !== undefined ? { installAt: job.installAt } : {}),
      ...(job.consentedTurns !== undefined ? { consentedTurns: job.consentedTurns } : {}),
      ...(job.local ? { local: true as const } : {}),
      ...(job.rollback ? { rollback: true as const } : {})
    }
  }
}

const hubs = new Map<string, RemoteUpdates>()

/** The one hub of a Mousse home in this process: every profile's Net and the app's registration share it. */
export function remoteUpdatesFor(home: string): RemoteUpdates {
  let key: string
  try {
    key = realpathSync.native(home)
  } catch {
    key = resolve(home)
  }
  let hub = hubs.get(key)
  if (!hub) hubs.set(key, (hub = new RemoteUpdates()))
  return hub
}

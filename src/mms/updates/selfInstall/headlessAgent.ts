import { remoteUpdateLimits, type RemoteUpdateJob, type RemoteUpdateLimits } from '../../../shared/remoteUpdates'
import type { RemoteUpdates } from '../remoteUpdates'
import { messageOf, settleSwitch, type LinuxInstaller } from './linuxInstaller'
import { switchLauncher, type SwitchKind } from './linuxLayout'

/** The hub's name for this service's own installer. */
export const SELF_INSTALLER = 'self-installer'

export interface HeadlessAgentDeps {
  hub: RemoteUpdates
  installer: LinuxInstaller
  /** Starts the restart outside this service (`spawnHandoff`); the service stops during it. */
  handoff(input: { from: string; to: string; kind: SwitchKind }): Promise<void>
  limits?: RemoteUpdateLimits
  now?: () => number
}

/**
 * Carries out update requests on a computer with no desktop app (#476 for headless installs): the same requests the
 * desktop app takes (`RemoteUpdateAgent`), from another computer, from Update everywhere and from `mousse-cli update
 * install`. It registers with the hub as the fallback installer, so a desktop app that connects takes over; it
 * prepares exactly the version asked for, waits out the countdown and the confirmed turns through `hub.begin`, then
 * switches the launcher and hands the restart to a process outside the service.
 */
export class HeadlessUpdateAgent {
  private preparing: { id: string; abort: AbortController } | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private installing = false
  private stopped = false
  private unsubscribe: (() => void) | null = null
  private readonly limits: RemoteUpdateLimits
  private readonly now: () => number

  constructor(private readonly deps: HeadlessAgentDeps) {
    this.limits = deps.limits ?? remoteUpdateLimits()
    this.now = deps.now ?? Date.now
  }

  start(): void {
    if (this.stopped) return
    this.unsubscribe = this.deps.hub.subscribe(() => this.sync())
    this.deps.hub.attachFallback(SELF_INSTALLER)
    this.sync()
  }

  stop(): void {
    this.stopped = true
    this.unsubscribe?.()
    this.clearTimer()
    this.preparing?.abort.abort()
    this.deps.hub.detach(SELF_INSTALLER)
  }

  private sync(): void {
    if (this.stopped || this.installing) return
    const { hub } = this.deps
    const job = hub.installs(SELF_INSTALLER) ? hub.current() : null
    // A request that ended, or one the desktop app took over, stops its download.
    if (this.preparing && (!job || job.id !== this.preparing.id)) this.preparing.abort.abort()
    if (!job) {
      this.clearTimer()
      return
    }
    if (job.phase === 'preparing' && this.preparing?.id !== job.id) void this.prepare(job)
    else if (job.phase === 'countdown' || job.phase === 'waiting') {
      if (!this.timer) this.at(job.installAt ?? this.now(), () => this.begin(job.id))
    } else this.clearTimer()
  }

  private async prepare(job: RemoteUpdateJob): Promise<void> {
    const abort = new AbortController()
    this.preparing = { id: job.id, abort }
    const { hub, installer } = this.deps
    try {
      const result = await installer.prepare(
        job.version,
        {
          step: (step) => hub.progress(SELF_INSTALLER, job.id, { phase: 'preparing', step }),
          percent: (percent) => hub.progress(SELF_INSTALLER, job.id, { phase: 'preparing', percent, step: 'downloading' })
        },
        abort.signal
      )
      if (abort.signal.aborted) return
      hub.progress(SELF_INSTALLER, job.id, result.ok ? { phase: 'ready' } : { phase: 'failed', error: result.error, detail: result.detail })
    } catch (error) {
      hub.progress(SELF_INSTALLER, job.id, { phase: 'failed', error: 'download_failed', detail: messageOf(error) })
    } finally {
      if (this.preparing?.id === job.id) this.preparing = null
    }
  }

  private begin(id: string): void {
    this.timer = null
    if (this.stopped || this.installing) return
    const { hub } = this.deps
    const answer = hub.begin(SELF_INSTALLER, id)
    if (!answer.go) {
      if (!answer.wait || !answer.job) return
      // Still counting down, or more turns run than were confirmed: ask again later.
      const at = answer.job.phase === 'waiting' ? this.now() + this.limits.busyRetryMs : (answer.job.installAt ?? this.now())
      this.at(at, () => this.begin(id))
      return
    }
    const job = hub.current()
    if (!job) return
    void this.install(job)
  }

  private async install(job: RemoteUpdateJob): Promise<void> {
    this.installing = true
    const { hub, installer } = this.deps
    hub.installStep(SELF_INSTALLER, job.id, 'installing')
    let switched: { from: string; release: () => void } | undefined
    try {
      switched = installer.activate(job.version, 'update')
      hub.installStep(SELF_INSTALLER, job.id, 'restarting')
      // The service stops during the handoff; the lock is let go by the handoff once this process is gone.
      await this.deps.handoff({ from: switched.from, to: job.version, kind: 'update' })
    } catch (error) {
      if (switched) {
        // Nothing restarts: the launcher goes back to the version that runs.
        try {
          switchLauncher(installer.install, switched.from)
          settleSwitch(installer.install, switched.from, `The restart could not start: ${messageOf(error)}`)
        } catch {
          // Reported below; the journal keeps the switch for the next start to settle.
        }
        switched.release()
      }
      this.installing = false
      hub.cancelHere(job.id, 'install_failed', messageOf(error))
    }
  }

  private at(time: number, run: () => void): void {
    this.clearTimer()
    this.timer = setTimeout(run, Math.max(0, time - this.now()))
    this.timer.unref?.()
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}

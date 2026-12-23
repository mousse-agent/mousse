/**
 * Runs of Cua Driver's official installer on this computer, one at a time and shared by every profile's driver
 * (`ComputerUseDriver`). The install is the computer's, not a profile's: one profile's update changes the driver every
 * profile runs. So a run waits until no profile's driver is in use (no call under way, no turn that used it still
 * running), stops every driver Mousse runs, installs, and then tells each driver to look again. Waiting matters twice:
 * on macOS the installer stops every running Cua Driver, and a driver started again forgets the window an agent picked
 * earlier in its turn.
 */

/** A profile's driver, as the runs see it. */
export interface DriverUser {
  /** No call runs now, and no turn that used the driver is still running. */
  idle(): boolean
  /** Stops the driver's MCP server; the next call starts the installed driver. */
  close(): Promise<void>
  /** A run started, ended or failed: look again, and tell the windows. */
  changed(): void
}

/** How often a waiting run looks whether every driver is free. */
const IDLE_POLL_MS = 2_000

export class DriverUpdates {
  private readonly users = new Set<DriverUser>()
  private current: { phase: 'waiting' | 'running'; done: Promise<void> } | undefined
  /** The last automatic update's failure, until a run succeeds. */
  private failure: string | undefined
  /** Drivers (path and version) an automatic update was tried for in this run of Mousse: each is tried once. */
  private readonly tried = new Set<string>()

  constructor(private readonly pollMs = IDLE_POLL_MS) {}

  /** Adds a profile's driver; returns its leave. */
  join(user: DriverUser): () => void {
    this.users.add(user)
    return () => { this.users.delete(user) }
  }

  /** The run now: waiting for the drivers to be free, or installing. */
  phase(): 'waiting' | 'running' | undefined {
    return this.current?.phase
  }

  /** Why the last automatic update failed; undefined once a run succeeds. */
  failed(): string | undefined {
    return this.failure
  }

  /** Keeps why an update did not bring the driver to its version, when the installer itself did not fail. */
  fail(reason: string): void {
    this.failure = reason
    this.tell()
  }

  /** True the first time the automatic update of `path` at `version` is asked for in this run of Mousse. */
  tryOnce(path: string, version: string): boolean {
    const key = `${path}\n${version}`
    if (this.tried.has(key)) return false
    this.tried.add(key)
    return true
  }

  /**
   * Runs `install` once every driver is free, after stopping them. A call while a run waits or runs joins that run. An
   * `update` run's failure is kept for Settings until a run succeeds.
   */
  run(install: () => Promise<void>, kind: 'install' | 'update'): Promise<void> {
    if (this.current) return this.current.done
    const entry: { phase: 'waiting' | 'running'; done: Promise<void> } = { phase: 'waiting', done: Promise.resolve() }
    this.current = entry
    entry.done = this.drive(entry, install, kind)
    return entry.done
  }

  private async drive(entry: { phase: 'waiting' | 'running' }, install: () => Promise<void>, kind: 'install' | 'update'): Promise<void> {
    try {
      this.tell()
      while (![...this.users].every((user) => user.idle())) await new Promise<void>((resolve) => { setTimeout(resolve, this.pollMs).unref?.() })
      entry.phase = 'running'
      this.tell()
      await Promise.all([...this.users].map((user) => user.close().catch(() => undefined)))
      await install()
      this.failure = undefined
    } catch (error) {
      if (kind === 'update') this.failure = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      if (this.current === entry) this.current = undefined
      this.tell()
    }
  }

  private tell(): void {
    for (const user of this.users) {
      try {
        user.changed()
      } catch {
        // One profile's listener never stops the others'.
      }
    }
  }
}

/** This computer's runs, shared by every profile in the service. */
export const driverUpdates = new DriverUpdates()

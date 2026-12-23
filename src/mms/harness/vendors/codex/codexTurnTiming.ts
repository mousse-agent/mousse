import { logMeasurement } from '../../../log/diag'
import { turnBoundaryMark } from '../../../diagnostics/turnBoundary'

/**
 * Where a Codex turn spends its time once Mousse hands it to Codex, logged once per chat in the daemon log as
 *
 * `[codex-turn] {"threadId":…,"process":"new"|"warm","spawnMs":…,"initializeMs":…,"ms":{"connected":…,"account":…,"admitted":…,"thread":…,"turnStarted":…,"firstOutput":…,"settled":…},"outcome":…}`
 *
 * Marks are milliseconds after the chat began: `connected` (the app-server answered `initialize`; a new process includes
 * its spawn), `account` (its sign-in checked), `admitted` (the thread's configuration read and its slot held),
 * `thread` (the Codex thread started or resumed), `turnStarted` (Codex accepted `turn/start`), `firstOutput` (the
 * turn's first item), `settled` (the chat ended). `spawnMs` and `initializeMs` are the process's own, for one this turn
 * started. The turn's start boundary (`turnBoundary.ts`) ends where this begins. Measurements only.
 */
export class CodexTurnTiming {
  private readonly start = performance.now()
  private readonly marks: [string, number][] = []
  private process?: { started: boolean; spawnMs?: number; initializeMs?: number }

  constructor(private readonly threadId: string, private readonly log: (line: string) => void = logMeasurement) {}

  /** A step was reached; the first of each label counts. It is a phase of the turn's boundary too (`turnBoundary.ts`). */
  mark(label: string): void {
    if (this.marks.some(([seen]) => seen === label)) return
    this.marks.push([label, performance.now() - this.start])
    turnBoundaryMark(this.threadId, `codex:${label}`)
  }

  /** The process the turn runs on: started for it (with its spawn and initialize times) or already warm. */
  processOf(launch: CodexLaunchTiming | undefined): void {
    if (this.process || !launch) return
    const started = launch.at >= this.start
    this.process = { started, ...(started ? { spawnMs: launch.spawnMs, ...(launch.initializeMs !== undefined ? { initializeMs: launch.initializeMs } : {}) } : {}) }
  }

  /** The chat ended: one line, then nothing more. */
  end(outcome: 'answered' | 'failed' | 'stopped'): void {
    this.mark('settled')
    const process = this.process
    const line = {
      threadId: this.threadId,
      ...(process ? { process: process.started ? 'new' : 'warm' } : {}),
      ...(process?.spawnMs !== undefined ? { spawnMs: Math.round(process.spawnMs) } : {}),
      ...(process?.initializeMs !== undefined ? { initializeMs: Math.round(process.initializeMs) } : {}),
      ms: Object.fromEntries(this.marks.map(([label, at]) => [label, Math.round(at)])),
      outcome
    }
    try {
      this.log(`[codex-turn] ${JSON.stringify(line)}`)
    } catch {
      // A log that cannot be written never fails a turn.
    }
  }
}

/** When an app-server was spawned (`performance.now()`), how long the spawn call took, and its `initialize` round trip. */
export interface CodexLaunchTiming {
  at: number
  spawnMs: number
  initializeMs?: number
}

/**
 * Why a restart cut a run off, across a real process death: a child daemon (tests/run/restartCause-child.ts) runs a turn
 * and goes down one way, then a new daemon boots on the same profile and reads why from the epoch the child left.
 * 1 Dec 2026: a crash on a full disk read as a clean restart, a requested stop forced past its deadline read as a crash.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import { crashChild } from '../support/build'

const roots: string[] = []
let executable: string
beforeAll(async () => {
  executable = await crashChild('tests/run/restartCause-child.ts', { target: 'node24' })
}, 120_000)
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

/** Runs the child until it goes down `mode`; returns the run it left and how the process ended. */
function goDown(mode: string): { profileHome: string; runId: string; status: number | null; stderr: string } {
  const profileHome = mkdtempSync(join(tmpdir(), 'mousse-restart-cause-'))
  roots.push(profileHome)
  const result = spawnSync(process.execPath, ['--no-warnings', executable, profileHome, mode], { timeout: 20_000, encoding: 'utf8' })
  const runId = /running (\S+)/.exec(result.stdout)?.[1]
  if (!runId) throw new Error(`the child never ran its turn: ${result.stdout}\n${result.stderr}`)
  return { profileHome, runId, status: result.status, stderr: result.stderr }
}

/** A new daemon on the profile: its boot recovers what the child left. */
function boot(profileHome: string) {
  const db = new ProfileDatabase({ profileHome })
  const store = new RunStore(db)
  const engine = new RunEngine({ store })
  const report = engine.reconcileOnBoot()
  return { db, store, report }
}

describe('a run cut off by a real process death says why the daemon went down', () => {
  it.each([
    // A real SQLite "database or disk is full", uncaught: the daemon's handler records a full disk.
    ['disk-full', 'storage_full', true],
    ['crash', 'crash', true],
    // The stop was asked for and recorded before it was forced past its deadline: never a crash.
    ['requested', 'requested', true],
    // Killed with no shutdown at all: a crash.
    ['abrupt', 'crash', true]
  ] as const)('%s → restartCause %s', (mode, cause, crashedForToolSafety) => {
    const child = goDown(mode)
    if (mode === 'disk-full') expect(child.stderr).toMatch(/database or disk is full/)
    const next = boot(child.profileHome)
    try {
      expect(next.report.interrupted).toEqual([child.runId])
      expect(next.store.getRun(child.runId)).toMatchObject({ status: 'interrupted', outcome: { interruptedBy: 'daemon_restart', restartCause: cause } })
      // None of them drained: boot recovery's tool safety still reads the daemon before as crashed.
      const previous = next.db.statement('SELECT ended_at, end_cause FROM daemon_epochs WHERE epoch = 1').get() as { ended_at: unknown; end_cause: unknown }
      expect(previous.ended_at === null).toBe(crashedForToolSafety)
      expect(previous.end_cause).toBe(mode === 'abrupt' ? 'live' : cause)
    } finally {
      next.db.close()
    }
  })
})

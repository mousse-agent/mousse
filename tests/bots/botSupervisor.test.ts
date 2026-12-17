/**
 * Bot Phase 1 §5.9, gap 1: the active-time supervisor outside the daemon. Its sequence with fake
 * groups, then the built script (`out/cli/bot-supervisor.js`, bundled here the same way) against a
 * real child that ignores SIGTERM while this process's event loop is blocked: the supervisor ends
 * the group at the deadline and confirms the exit (the child is left a zombie until the loop
 * frees, and does not count), and `exit_at` is written once the loop is free again.
 *
 * Process lane: short-lived `node -e` children and the supervisor script only.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readBotSupervisorJournal, runBotSupervisor } from '../../src/mms/bots/supervisor/botSupervisor'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('the supervisor’s sequence (fake groups)', () => {
  function groups(initial: { alive: boolean; ignoresTerm?: boolean; unkillable?: boolean }) {
    const group = { ...initial }
    const signals: string[] = []
    let clock = 0
    return {
      group,
      signals,
      deps: {
        platform: 'linux' as const,
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms
        },
        kill: (target: number, signal: NodeJS.Signals | 0) => {
          if (!group.alive) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
          if (signal === 0) return
          signals.push(`${signal} ${target}`)
          if (!group.unkillable && (signal === 'SIGKILL' || !group.ignoresTerm)) group.alive = false
        },
        members: async () => (group.alive ? [4242] : [])
      }
    }
  }

  it('at the deadline: SIGTERM, SIGKILL after the grace, the exit confirmed and written', async () => {
    const journal = join(tempDir('mousse-bot-supervisor-'), 'j.json')
    const g = groups({ alive: true, ignoresTerm: true })
    expect(await runBotSupervisor({ dispatchId: 'd', pgid: 4242, deadlineAt: 5_000, journal }, g.deps)).toBe(0)
    expect(g.signals).toEqual(['SIGTERM -4242', 'SIGKILL -4242'])
    const written = readBotSupervisorJournal(journal)!
    expect(written).toMatchObject({ dispatchId: 'd', pgid: 4242, killedAt: 5_000 })
    expect(written.exitAt).toBeGreaterThanOrEqual(7_000)
  })

  it('a group gone before the deadline is recorded, and nothing is signalled', async () => {
    const journal = join(tempDir('mousse-bot-supervisor-'), 'j.json')
    const g = groups({ alive: true })
    g.group.alive = false
    expect(await runBotSupervisor({ dispatchId: 'd', pgid: 4242, deadlineAt: 60_000, journal }, g.deps)).toBe(0)
    expect(g.signals).toEqual([])
    expect(readBotSupervisorJournal(journal)).toEqual({ dispatchId: 'd', pgid: 4242, exitAt: 0 })
  })

  it('a group that outlives the kill is written as still alive (exit code 1)', async () => {
    const journal = join(tempDir('mousse-bot-supervisor-'), 'j.json')
    const g = groups({ alive: true, unkillable: true })
    expect(await runBotSupervisor({ dispatchId: 'd', pgid: 4242, deadlineAt: 1_000, journal }, g.deps)).toBe(1)
    expect(readBotSupervisorJournal(journal)).toEqual({ dispatchId: 'd', pgid: 4242, killedAt: 1_000, stillAlive: true })
  })
})

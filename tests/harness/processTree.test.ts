import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { descendantsOf, killProcessTree, readProcessTable, readStartTime, type ProcessEntry } from '../../src/mms/harness/processTree.mjs'
import { killTree } from '../../src/mms/harness/spawn'

// The POSIX path with a recorded process table and signals; the real processes are exercised by
// piRuntimeProcess.test.ts and scripts/check-pi-runtime-install.mjs (Linux under WSL).

/** Mousse (100, its own group 100) started Pi (200, group 200); Pi's shell is detached (300, group 300). */
const TABLE: ProcessEntry[] = [
  { pid: 1, ppid: 0, pgid: 1 },
  { pid: 100, ppid: 1, pgid: 100 },
  { pid: 200, ppid: 100, pgid: 200 },
  { pid: 210, ppid: 200, pgid: 200 },
  { pid: 300, ppid: 200, pgid: 300 },
  { pid: 310, ppid: 300, pgid: 300 },
  { pid: 320, ppid: 310, pgid: 320 },
  // A child Pi left in Mousse's own group: killed by pid, the group never signalled.
  { pid: 400, ppid: 200, pgid: 100 },
  { pid: 500, ppid: 1, pgid: 500 }
].map((entry) => ({ ...entry, started: `t${entry.pid}` }))

function recorder(options: { gone?: number[] } = {}) {
  const signals: string[] = []
  const kill = (target: number, signal: NodeJS.Signals | 0) => {
    if (options.gone?.includes(Math.abs(target))) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
    if (signal !== 0) signals.push(`${signal} ${target}`)
  }
  return { signals, kill }
}

describe('process tree kill', () => {
  it('finds every descendant, across process groups', () => {
    expect(descendantsOf(TABLE, 200).map((entry) => entry.pid)).toEqual([210, 300, 400, 310, 320])
  })

  it('freezes the tree, kills descendant groups then the child\'s group, and signals by pid only what no group covers', async () => {
    const { signals, kill } = recorder()
    await killProcessTree(200, { platform: 'linux', kill, table: async () => TABLE, self: 100 })
    expect(signals).toEqual([
      'SIGSTOP -200',
      'SIGSTOP -300', 'SIGSTOP 400', 'SIGSTOP -320',
      'SIGKILL -300', 'SIGKILL -320',
      'SIGKILL -200',
      'SIGKILL 400'
    ])
    // Never Mousse's group (100), an unrelated process (500) or init's group.
    expect(signals.some((entry) => / -?(100|500|1)$/.test(entry))).toBe(false)
  })

  it('does not kill a pid that was reused after it was found', async () => {
    const { signals, kill } = recorder()
    // Once 400 is frozen, the next read shows another program at its pid.
    const reused = TABLE.map((entry) => (entry.pid === 400 ? { ...entry, started: 'someone else' } : entry))
    await killProcessTree(200, { platform: 'linux', kill, table: async () => (signals.includes('SIGSTOP 400') ? reused : TABLE), self: 100 })
    expect(signals).toContain('SIGSTOP 400')
    expect(signals).not.toContain('SIGKILL 400')
  })

  it('without a handle, leaves the child alone once its pid shows another start time', async () => {
    const { signals, kill } = recorder()
    // Pi alone; once frozen, its pid shows another program, in no group of Pi's.
    const pi = TABLE.filter((entry) => [1, 100, 200].includes(entry.pid))
    const reused = pi.map((entry) => (entry.pid === 200 ? { ...entry, started: 'someone else' } : entry))
    await killProcessTree(200, { platform: 'linux', kill, table: async () => (signals.length ? reused : pi), self: 100 })
    expect(signals).toEqual(['SIGSTOP -200'])
  })

  it('kills everything it froze when a later read of the table fails', async () => {
    const { signals, kill } = recorder()
    const tables = [TABLE, TABLE]
    await killProcessTree(200, { platform: 'linux', kill, table: async () => tables.shift(), self: 100 })
    const frozen = signals.filter((entry) => entry.startsWith('SIGSTOP')).map((entry) => entry.replace('SIGSTOP', 'SIGKILL'))
    expect(frozen).toHaveLength(4)
    expect(signals.filter((entry) => entry.startsWith('SIGKILL')).sort()).toEqual(frozen.sort())
  })

  it('reads the table again until no new descendant appears', async () => {
    const later = [...TABLE, { pid: 600, ppid: 310, pgid: 600, started: 't600' }]
    const tables = [TABLE, later, later, later]
    const { signals, kill } = recorder()
    await killProcessTree(200, { platform: 'darwin', kill, table: async () => tables.shift(), self: 100 })
    expect(signals).toContain('SIGSTOP -600')
    expect(signals).toContain('SIGKILL -600')
    expect(signals.indexOf('SIGKILL -600')).toBeLessThan(signals.indexOf('SIGKILL -200'))
  })

  it('finds a shell the child started between the first read and the freeze', async () => {
    // Pi has no children at the first read; by the time it is stopped, its detached shell exists.
    const childless = TABLE.filter((entry) => ![210, 300, 310, 320, 400].includes(entry.pid))
    const tables = [childless, TABLE, TABLE, TABLE]
    const { signals, kill } = recorder()
    await killProcessTree(200, { platform: 'linux', kill, table: async () => tables.shift(), self: 100 })
    expect(signals[0]).toBe('SIGSTOP -200')
    expect(signals).toEqual(expect.arrayContaining(['SIGSTOP -300', 'SIGSTOP -320', 'SIGKILL -300', 'SIGKILL -320']))
    expect(signals.at(-2)).toBe('SIGKILL -200')
  })

  it('signals a child that leads no group by pid, and never Mousse\'s own group', async () => {
    // Pi left in Mousse's group 100, with a child 210 there too.
    const table = TABLE.map((entry) => (entry.pid === 200 || entry.pid === 210 ? { ...entry, pgid: 100 } : entry))
    const { signals, kill } = recorder()
    await killProcessTree(200, { platform: 'linux', kill, table: async () => table, self: 100 })
    expect(signals[0]).toBe('SIGSTOP 200')
    expect(signals).toContain('SIGKILL 200')
    expect(signals).toContain('SIGKILL 210')
    expect(signals.some((entry) => entry.endsWith(' -100') || entry.endsWith(' -200'))).toBe(false)
    // A child whose pid is Mousse's own group id (only possible through pid reuse) is never a group target.
    const odd = recorder()
    const selfInChildGroup = TABLE.map((entry) => (entry.pid === 100 ? { ...entry, pgid: 200 } : entry))
    await killProcessTree(200, { platform: 'linux', kill: odd.kill, table: async () => selfInChildGroup, self: 100 })
    expect(odd.signals.some((entry) => entry.endsWith(' -200'))).toBe(false)
    expect(odd.signals).toContain('SIGKILL 200')
  })

  it('kills the child\'s group when ps is unavailable', async () => {
    const { signals, kill } = recorder()
    await killProcessTree(200, { platform: 'linux', kill, table: async () => undefined, self: 100 })
    expect(signals).toEqual(['SIGSTOP -200', 'SIGKILL -200'])
  })

  it('uses taskkill /T on Windows', async () => {
    const calls: Array<[string, readonly string[]]> = []
    const run = ((command: string, args: readonly string[], _options: unknown, done: () => void) => (calls.push([command, args]), done())) as never
    await killProcessTree(200, { platform: 'win32', run })
    expect(calls).toEqual([['taskkill', ['/pid', '200', '/T', '/F']]])
  })

  it('parses ps output and gives up when ps fails', async () => {
    const answering = (error: Error | null, stdout: string) => ((_file: string, _args: string[], _options: unknown, done: (error: Error | null, stdout: string) => void) => done(error, stdout)) as never
    expect(await readProcessTable(answering(null, '    1     0     1 Mon Dec 21 04:09:55 2026\n  200   100   200 Mon Dec 21 04:10:02 2026\n  bad line\n'))).toEqual([
      { pid: 1, ppid: 0, pgid: 1, started: 'Mon Dec 21 04:09:55 2026' },
      { pid: 200, ppid: 100, pgid: 200, started: 'Mon Dec 21 04:10:02 2026' }
    ])
    expect(await readProcessTable(answering(new Error('exit 1'), ''))).toBeUndefined()
    expect(await readProcessTable((() => { throw new Error('ENOENT') }) as never)).toBeUndefined()
  })

  it.skipIf(process.platform === 'linux')('reads a start time from ps where there is no procfs', () => {
    const run = ((command: string, args: readonly string[]) => ({ status: 0, stdout: args.includes('999') ? 'Mon Oct 26 14:30:00 2026\n' : '' })) as never
    expect(readStartTime(999, run)).toBe('ps:Mon Oct 26 14:30:00 2026')
    expect(readStartTime(998, (() => ({ status: 1, stdout: '' })) as never)).toBeUndefined()
  })
})

// Node reaps a child the moment it exits, and its pid is free for another program from then on. The tree kill reads the
// process list without blocking, so the child can exit and be reaped while `ps` runs: nothing may then be signalled on
// what that read showed.
describe.skipIf(process.platform === 'win32')('a child reaped while the tree kill reads the process list', () => {
  it('is never signalled once its handle shows it exited, though the list read before that shows it running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-slow-ps-'))
    const release = join(dir, 'release')
    const calls = join(dir, 'calls')
    const realPs = execFileSync('/bin/sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).trim()
    // A slow `ps`: it lists the processes at once, as `ps` does, and answers only once the test releases it.
    writeFileSync(join(dir, 'ps'), [
      '#!/bin/sh',
      `echo start >> "${calls}"`,
      `out=$("${realPs}" "$@")`,
      `while [ ! -e "${release}" ]; do sleep 0.02; done`,
      `printf '%s\\n' "$out"`,
      `echo end >> "${calls}"`
    ].join('\n'), { mode: 0o755 })
    appendFileSync(calls, '')
    const path = process.env.PATH
    process.env.PATH = `${dir}:${path}`
    const child = spawn('/bin/sh', ['-c', 'exec sleep 0.3'], { detached: true, stdio: 'ignore' })
    const pid = child.pid!
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    const signals: string[] = []
    const real = process.kill.bind(process)
    const spy = vi.spyOn(process, 'kill').mockImplementation(((target: number, signal?: string | number) => {
      if (signal !== 0 && Math.abs(target) === pid) signals.push(`${signal} ${target} ${child.exitCode === null && child.signalCode === null ? 'while running' : 'after exit'}`)
      return real(target, signal)
    }) as typeof process.kill)
    let lines: string[] = []
    try {
      const killing = killTree(child)
      await exited
      writeFileSync(release, '')
      await killing
      lines = readFileSync(calls, 'utf8').split('\n').filter(Boolean)
    } finally {
      spy.mockRestore()
      process.env.PATH = path
      rmSync(dir, { recursive: true, force: true })
    }
    // The kill had finished: it read the list through the slow `ps`, and no read was still running.
    expect(lines.filter((line) => line === 'start').length).toBeGreaterThan(0)
    expect(lines.filter((line) => line === 'end').length).toBe(lines.filter((line) => line === 'start').length)
    expect(signals).toEqual([])
  })
})

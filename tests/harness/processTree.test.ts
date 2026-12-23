import { execFileSync, spawn, spawnSync } from 'node:child_process'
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

/** Signals recorded; a pid in `gone` answers ESRCH, and so does the group of a pid in `noGroup`. */
function recorder(options: { gone?: number[]; noGroup?: number[] } = {}) {
  const signals: string[] = []
  const kill = (target: number, signal: NodeJS.Signals | 0) => {
    if (options.gone?.includes(Math.abs(target)) || (target < 0 && options.noGroup?.includes(-target))) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
    if (signal !== 0) signals.push(`${signal} ${target}`)
  }
  return { signals, kill }
}

/** Start times as the recorded table shows them: the default reads `/proc`, which must never be read for made-up pids. */
const fromList = async (pids: number[], list: readonly ProcessEntry[] | undefined) => new Map(pids.map((pid) => [pid, list?.find((entry) => entry.pid === pid)?.started]))
const recorded = { platform: 'linux' as const, self: 100, starts: fromList }

describe('process tree kill', () => {
  it('finds every descendant, across process groups', () => {
    expect(descendantsOf(TABLE, 200).map((entry) => entry.pid)).toEqual([210, 300, 400, 310, 320])
  })

  it('freezes the child\'s group before any read, kills descendant groups then the child\'s group, and signals by pid only what no group covers', async () => {
    const { signals, kill } = recorder()
    const atFirstRead: string[][] = []
    await killProcessTree(200, { ...recorded, kill, table: async () => (atFirstRead.push([...signals]), TABLE) })
    expect(atFirstRead[0]).toEqual(['SIGSTOP -200'])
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
    await killProcessTree(200, { ...recorded, kill, table: async () => (signals.includes('SIGSTOP 400') ? reused : TABLE) })
    expect(signals).toContain('SIGSTOP 400')
    expect(signals).not.toContain('SIGKILL 400')
  })

  it('without a handle, leaves alone a pid that shows another start time since it was frozen', async () => {
    const { signals, kill } = recorder()
    // Pi alone, frozen; by the last look its pid has another start time, and no member of its group is left.
    const pi = TABLE.filter((entry) => [1, 100, 200].includes(entry.pid))
    let looks = 0
    const starts = async (pids: number[]) => new Map(pids.map((pid) => [pid, looks++ === 0 ? 't200' : 'someone else']))
    await killProcessTree(200, { ...recorded, kill, table: async () => pi, starts })
    expect(signals).toEqual(['SIGSTOP -200'])
  })

  // The handle shows the child exited before the kill (Pi's `died`): its pid may be another program's by now. Its group's
  // id stays reserved while the group has members, so only a group with members and no process at its pid is the child's.
  it.each([
    {
      at: 'another program at its pid, leading a group with a member',
      rows: [{ pid: 200, ppid: 1, pgid: 200, started: 'another program' }, { pid: 210, ppid: 200, pgid: 200, started: 't210' }],
      expected: []
    },
    {
      at: 'no process at its pid, a member left in its group',
      rows: [{ pid: 210, ppid: 1, pgid: 200, started: 't210' }],
      expected: ['SIGSTOP -200', 'SIGKILL -200']
    }
  ])('a child reaped before the kill, with $at', async ({ rows, expected }) => {
    const { signals, kill } = recorder()
    const table = [...TABLE.filter((entry) => [1, 100].includes(entry.pid)), ...rows]
    await killProcessTree(200, { ...recorded, kill, table: async () => table, exited: () => true })
    expect(signals).toEqual(expected)
  })

  it('kills everything it froze when a later read of the table fails', async () => {
    const { signals, kill } = recorder()
    const tables = [TABLE]
    await killProcessTree(200, { ...recorded, kill, table: async () => tables.shift() })
    const frozen = signals.filter((entry) => entry.startsWith('SIGSTOP')).map((entry) => entry.replace('SIGSTOP', 'SIGKILL'))
    expect(frozen).toHaveLength(4)
    expect(signals.filter((entry) => entry.startsWith('SIGKILL')).sort()).toEqual(frozen.sort())
  })

  it('reads the table again until no new descendant appears', async () => {
    const later = [...TABLE, { pid: 600, ppid: 310, pgid: 600, started: 't600' }]
    const tables = [TABLE, later, later]
    const { signals, kill } = recorder()
    // macOS: start times come from the table itself.
    await killProcessTree(200, { platform: 'darwin', kill, table: async () => tables.shift(), self: 100 })
    expect(signals).toContain('SIGSTOP -600')
    expect(signals).toContain('SIGKILL -600')
    expect(signals.indexOf('SIGKILL -600')).toBeLessThan(signals.indexOf('SIGKILL -200'))
  })

  it('signals a child that leads no group by pid, and never Mousse\'s own group', async () => {
    // Pi left in Mousse's group 100, with a child 210 there too: no group has Pi's pid as its id.
    const table = TABLE.map((entry) => (entry.pid === 200 || entry.pid === 210 ? { ...entry, pgid: 100 } : entry))
    const { signals, kill } = recorder({ noGroup: [200] })
    await killProcessTree(200, { ...recorded, kill, table: async () => table })
    expect(signals[0]).toBe('SIGSTOP 200')
    expect(signals).toContain('SIGKILL 200')
    expect(signals).toContain('SIGKILL 210')
    expect(signals.some((entry) => entry.endsWith(' -100') || entry.endsWith(' -200'))).toBe(false)
  })

  it('kills the child\'s group when ps is unavailable', async () => {
    const { signals, kill } = recorder()
    await killProcessTree(200, { ...recorded, kill, table: async () => undefined })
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
// process list without blocking, so it freezes the child before the first read: a frozen child cannot exit by itself,
// and nothing is signalled on a read the child could have outlived.
describe.skipIf(process.platform === 'win32')('the tree kill with a slow process list', () => {
  const realPs = (): string => execFileSync('/bin/sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).trim()
  const stateOf = (pid: number): string => spawnSync(realPs(), ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()
  /** Runs `body` in a process of its own, as Mousse, and returns what it said. */
  const runMousse = (body: string): string => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process'
    import { writeSync } from 'node:fs'
    import { killProcessTree } from ${JSON.stringify(new URL('../../src/mms/harness/processTree.mjs', import.meta.url).href)}
    const say = (line) => writeSync(1, line + '\\n')
    ${body}`], { encoding: 'utf8', timeout: 20_000 }).stdout

  it('freezes the child before the list is read, then kills it as itself, never after its exit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-slow-ps-'))
    const release = join(dir, 'release')
    const calls = join(dir, 'calls')
    const ps = realPs()
    // A slow `ps`: it lists the processes at once, as `ps` does, and answers only once the test releases it.
    writeFileSync(join(dir, 'ps'), [
      '#!/bin/sh',
      `echo start >> "${calls}"`,
      `out=$("${ps}" "$@")`,
      `while [ ! -e "${release}" ]; do sleep 0.02; done`,
      `printf '%s\\n' "$out"`,
      `echo end >> "${calls}"`
    ].join('\n'), { mode: 0o755 })
    appendFileSync(calls, '')
    const path = process.env.PATH
    process.env.PATH = `${dir}:${path}`
    // It would exit by itself within the first read.
    const child = spawn('/bin/sh', ['-c', 'exec sleep 0.3'], { detached: true, stdio: 'ignore' })
    const pid = child.pid!
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    const signals: string[] = []
    const real = process.kill.bind(process)
    const spy = vi.spyOn(process, 'kill').mockImplementation(((target: number, signal?: string | number) => {
      if (signal !== 0 && Math.abs(target) === pid) signals.push(`${signal} ${target} ${child.exitCode === null && child.signalCode === null ? 'while running' : 'after exit'}`)
      return real(target, signal)
    }) as typeof process.kill)
    let state = ''
    let lines: string[] = []
    try {
      const killing = killTree(child)
      await vi.waitFor(() => expect(readFileSync(calls, 'utf8')).toContain('start'))
      // While the first read is under way, the child is already stopped.
      state = execFileSync(ps, ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()
      writeFileSync(release, '')
      await killing
      await exited
      lines = readFileSync(calls, 'utf8').split('\n').filter(Boolean)
    } finally {
      spy.mockRestore()
      process.env.PATH = path
      rmSync(dir, { recursive: true, force: true })
      try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ }
    }
    expect(state).toMatch(/^T/)
    expect(child.signalCode).toBe('SIGKILL')
    expect(signals).toEqual([`SIGSTOP -${pid} while running`, `SIGKILL -${pid} while running`])
    // The kill had finished when its promise settled: no read was still running.
    expect(lines.filter((line) => line === 'end').length).toBe(lines.filter((line) => line === 'start').length)
  })

  // Mousse exits while the list is still being read (an update restarts it, a crash): nothing runs after that.
  it.each([
    ['exits', 'process.exit(0)'],
    ['crashes', "throw new Error('crash')"]
  ])('leaves no child stopped when Mousse %s before the kill is through', async (_how, leave) => {
    const pid = Number(runMousse(`
      const child = spawn('/bin/sh', ['-c', 'exec sleep 300'], { detached: true, stdio: 'ignore' })
      await new Promise((resolve) => child.once('spawn', resolve))
      say(child.pid)
      void killProcessTree(child.pid, { exited: () => child.exitCode !== null || child.signalCode !== null, table: () => new Promise(() => {}) })
      ${leave}`))
    try {
      expect(pid).toBeGreaterThan(0)
      // Ended, or a zombie where nothing collects it: never stopped.
      await vi.waitFor(() => expect(stateOf(pid)).toMatch(/^Z|^$/))
    } finally {
      try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ }
    }
  })

  it('ends every group and process frozen so far when Mousse exits, a reaped child\'s group only while it is its own', () => {
    const frozenTree = (reapedMeanwhile: boolean): string[] => runMousse(`
      let reads = 0
      let gone = false
      const table = () => {
        reads += 1
        if (reads === 1) return ${JSON.stringify(TABLE)}
        gone = ${reapedMeanwhile}
        setImmediate(() => process.exit(0))
        return new Promise(() => {})
      }
      void killProcessTree(200, { self: 100, exited: () => gone, table, starts: () => new Map(), kill: (target, name) => say(name + ' ' + target) })`).trim().split('\n')
    expect(frozenTree(false)).toEqual([
      'SIGSTOP -200', 'SIGSTOP -300', 'SIGSTOP 400', 'SIGSTOP -320',
      'SIGKILL -300', 'SIGKILL -320', 'SIGKILL -200', 'SIGKILL 400'
    ])
    expect(frozenTree(true).slice(4)).toEqual(['SIGKILL -300', 'SIGKILL -320', 'SIGCONT -200', 'SIGKILL 400'])
  })

  it.each([
    ['frozen alone', false, [{ pid: 200, ppid: 100, pgid: 100 }, { pid: 300, ppid: 200, pgid: 300 }], ['SIGSTOP 200', 'SIGSTOP -300', 'SIGKILL -300', 'SIGKILL 200']],
    ['reaped before the kill, with its group', true, [{ pid: 210, ppid: 1, pgid: 200 }, { pid: 300, ppid: 210, pgid: 300 }], ['SIGSTOP -200', 'SIGSTOP -300', 'SIGKILL -300', 'SIGKILL -200']]
  ])('ends a child %s when Mousse exits', (_how, reaped, tree, signals) => {
    const said = runMousse(`
      let reads = 0
      const table = () => {
        reads += 1
        if (reads === 1) return ${JSON.stringify([{ pid: 100, ppid: 1, pgid: 100 }, ...tree])}
        setImmediate(() => process.exit(0))
        return new Promise(() => {})
      }
      const kill = (target, name) => {
        if (target === -200 && ${!reaped}) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
        if (name) say(name + ' ' + target)
      }
      void killProcessTree(200, { self: 100, exited: () => ${reaped}, table, starts: () => new Map(), kill })`)
    expect(said.trim().split('\n')).toEqual(signals)
  })

  it('signals nothing at exit once every kill is through', async () => {
    const before = process.listenerCount('exit')
    const kills = [200, 300].map((pid) => killProcessTree(pid, { ...recorded, table: async () => TABLE, exited: () => false, kill: () => undefined }))
    expect(process.listenerCount('exit')).toBe(before + 1)
    await Promise.all(kills)
    expect(process.listenerCount('exit')).toBe(before)
  })

  // Without a handle the child is known by its start time. `ps` prints it from the boot time and the clock, so a clock change
  // moves every one; `/proc`'s start ticks do not move.
  it.skipIf(process.platform !== 'linux')('without a handle, kills the child it froze though every start time ps prints moved', async () => {
    // A child with a member in its group: the kill reads the list a second time, after the clock moved.
    const child = spawn('/bin/sh', ['-c', 'sleep 300 & wait'], { detached: true, stdio: 'ignore' })
    const pid = child.pid!
    await vi.waitFor(async () => expect((await readProcessTable())?.some((row) => row.ppid === pid)).toBe(true))
    let reads = 0
    const table = async () => {
      const rows = await readProcessTable()
      reads += 1
      return reads === 1 ? rows : rows?.map((row) => ({ ...row, started: `${row.started} (the clock moved)` }))
    }
    try {
      await killProcessTree(pid, { table })
      await vi.waitFor(() => expect(child.signalCode).toBe('SIGKILL'))
    } finally {
      try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ }
    }
    expect(reads).toBeGreaterThan(1)
  })
})

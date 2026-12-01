/**
 * Mousse's command runner (`src/mms/bots/sandbox/commandRunner.ts`, docs/plans/bot-command-runner.md): which commands it
 * keeps and fences, and, with real processes, that it owns a command's whole lifetime: on Windows through its helper's Job
 * object, on Linux through the sandbox's PID namespace. The real-process rows run only where that platform and its program
 * are present (Windows with the built helper, Linux with bubblewrap).
 *
 * The inputs (test-the-claim §4): a command that exits leaving a detached program behind; one stopped while it runs with
 * a detached program; one whose exit code and quoted arguments must come through; a kept command answered under the
 * revision it was kept with, a newer one, twice; the setting changing with kept and running commands.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotCommandRunner, RUNNER_NOT_STARTED, botRunnerRoute, findBotRunnerHelper, runnerLifetime, runnerSpawn } from '../../../src/mms/bots/sandbox/commandRunner'
import { BotWatchers, type WatcherEnd } from '../../../src/mms/bots/watchers'
import { onChildPath } from '../../../src/mms/bots/sandbox/probe'

describe('the route and how a command is owned', () => {
  it.each([
    [undefined, 'runner'],
    ['', 'runner'],
    ['legacy', 'legacy'],
    [' LEGACY ', 'legacy'],
    ['off', 'legacy'],
    ['0', 'legacy'],
    ['runner', 'runner']
  ])('MOUSSE_BOT_RUNNER=%s: %s', (value, route) => {
    expect(botRunnerRoute(value === undefined ? {} : { MOUSSE_BOT_RUNNER: value })).toBe(route)
  })

  it.each([
    ['win32', 'open', 'C:\\helper.exe', 'job_object'],
    ['win32', 'open', undefined, 'process_tree'],
    ['linux', 'held', undefined, 'pid_namespace'],
    ['linux', 'open', undefined, 'process_group'],
    ['darwin', 'held', undefined, 'process_group'],
    ['darwin', 'open', undefined, 'process_group']
  ] as const)('%s, %s, helper %s: %s', (platform, kind, helper, lifetime) => {
    expect(runnerLifetime(platform, kind, helper)).toBe(lifetime)
  })

  it('open on Windows with the helper: the helper, given exactly the line Node gives a shell; without it, a shell as before', () => {
    const env = { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }
    const folders = { cwd: 'C:\\bot', writable: ['C:\\bot'], readOnly: [] }
    expect(runnerSpawn({ policy: { kind: 'open', revision: 1 }, command: 'npm test', folders, platform: 'win32', env, helper: 'C:\\h.exe' }).program)
      .toEqual({ file: 'C:\\h.exe', args: [expect.stringMatching(/cmd\.exe \/d \/s \/c "npm test"$/)] })
    expect(runnerSpawn({ policy: { kind: 'open', revision: 1 }, command: 'npm test', folders, platform: 'win32', env, helper: undefined }).program).toBeUndefined()
  })
})

describe('commands the runner keeps and fences', () => {
  const start = { what: 'make test' }
  const make = () => {
    let revision = 1
    const runner = new BotCommandRunner<typeof start>({ revision: () => revision })
    return { runner, set: (next: number) => { revision = next } }
  }

  it("is let through once, under the revision it was kept with, while that is still the bot's", () => {
    const { runner } = make()
    runner.hold({ id: 'rem_1', botId: 'b', revision: 1, command: 'make test', start })
    expect(runner.launches('b')).toEqual(['rem_1'])
    expect(runner.take('b', 'rem_1', 1).start).toBe(start)
    expect(() => runner.take('b', 'rem_1', 1)).toThrow(expect.objectContaining({ code: 'launch_gone' }))
  })

  it("another bot's answer, or one under an older revision, starts nothing", () => {
    const { runner, set } = make()
    runner.hold({ id: 'rem_1', botId: 'b', revision: 1, command: 'x', start })
    expect(() => runner.take('other', 'rem_1', 1)).toThrow(expect.objectContaining({ code: 'launch_gone' }))
    set(2)
    expect(() => runner.take('b', 'rem_1', 1)).toThrow(expect.objectContaining({ code: 'stale' }))
    expect(runner.holds('rem_1')).toBe(false)
  })

  it('a change drops what was kept under another revision and names what runs under it', () => {
    const { runner, set } = make()
    runner.hold({ id: 'rem_kept', botId: 'b', revision: 1, command: 'x', start })
    runner.started('rem_run', 'b', 1)
    runner.started('rem_other', 'c', 1)
    set(2)
    expect(runner.current('b', 1)).toBe(false)
    expect(runner.fence('b', 2)).toEqual({ dropped: ['rem_kept'], stale: ['rem_run'] })
    expect(runner.launches('b')).toEqual([])
    expect(runner.ended('rem_run')).toEqual({ botId: 'b', revision: 1 })
  })
})

// -- Real processes ------------------------------------------------------------------------------------------------

let dir: string
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'mousse-runner-')) })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
async function until(check: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
const pidIn = async (file: string) => { await until(() => existsSync(file) && readFileSync(file, 'utf8').trim().length > 0); return Number(readFileSync(file, 'utf8').trim()) }

/** A watcher started as the engine starts one, and how it ends. */
function run(command: string, program: { file: string; args: string[] } | undefined, cwd = dir) {
  let ended: { end: WatcherEnd; tail: string } | undefined
  const watchers = new BotWatchers({ onEnd: (_spec, end, tail) => { ended = { end, tail } } })
  const id = `rem_${Math.random().toString(16).slice(2)}`
  watchers.start({ id, botId: 'b', title: 't', command, limitMs: 60_000, cwd, env: process.env, ...(program ? { program } : {}) })
  return { watchers, id, ended: () => ended }
}

const helper = process.platform === 'win32' ? findBotRunnerHelper() : undefined
describe.skipIf(!helper)('Windows: a command runs in its Job object (the helper)', () => {
  const node = process.execPath
  /** A program the command detaches (`start /b`), which writes its pid and runs on. */
  const detached = (pidFile: string) => {
    const script = join(dir, `child-${Math.random().toString(16).slice(2)}.js`)
    writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`)
    return `start "" /b "${node}" "${script}"`
  }
  const spawnOf = (command: string) => runnerSpawn({ policy: { kind: 'open', revision: 1 }, command, folders: { cwd: dir, writable: [dir], readOnly: [] }, platform: 'win32', env: process.env, helper }).program!

  it('a program it detached ends when the command exits, and the command output says so', async () => {
    const pidFile = join(dir, 'exit.pid')
    const command = `${detached(pidFile)} & ping -n 3 127.0.0.1 >nul & exit 4`
    const job = run(command, spawnOf(command))
    const child = await pidIn(pidFile)
    await until(() => job.ended() !== undefined)
    expect(job.ended()!.end).toEqual({ kind: 'exit', code: 4 })
    expect(job.ended()!.tail).toContain('mousse-bot-run: Mousse ended 1 program the command left running.')
    await until(() => !alive(child))
  })

  it('the control: without the helper, the same detached program outlives the command (and holds its output open)', async () => {
    const pidFile = join(dir, 'control.pid')
    const job = run(`${detached(pidFile)} & ping -n 2 127.0.0.1 >nul & exit 4`, undefined)
    const child = await pidIn(pidFile)
    try {
      await new Promise((resolve) => setTimeout(resolve, 3_000))
      expect(alive(child)).toBe(true)
      expect(job.ended()).toBeUndefined()
    } finally {
      process.kill(child)
      job.watchers.close()
    }
  })

  it('a stop ends the command and a program it detached', async () => {
    const pidFile = join(dir, 'stop.pid')
    const command = `${detached(pidFile)} & ping -n 60 127.0.0.1 >nul`
    const job = run(command, spawnOf(command))
    const child = await pidIn(pidFile)
    expect(job.watchers.stop(job.id)).toBe(true)
    await until(() => !alive(child))
    expect(job.ended()!.end).toEqual({ kind: 'stopped' })
  })

  it('the command line, its quotes and its exit code come through as a shell gives them', async () => {
    const command = `"${node}" -e "console.log(process.argv.slice(1).join('|')); process.exit(7)" "a b" c`
    const job = run(command, spawnOf(command))
    await until(() => job.ended() !== undefined)
    expect(job.ended()!.end).toEqual({ kind: 'exit', code: 7 })
    expect(job.ended()!.tail).toContain('a b|c')
  })

  it('a command line it cannot start never runs, and says so with its own exit code', () => {
    const result = spawnSync(helper!, ['C:\\no\\such\\program.exe'], { encoding: 'utf8', windowsHide: true })
    expect(result.status).toBe(RUNNER_NOT_STARTED)
    expect(result.stderr).toMatch(/^mousse-bot-run: the command could not be started/)
  })
})

const bwrap = process.platform === 'linux' ? onChildPath('bwrap', process.env) : undefined
const bwrapWorks = Boolean(bwrap) && spawnSync(bwrap!, ['--unshare-pid', '--ro-bind', '/', '/', 'true']).status === 0
describe.skipIf(!bwrapWorks)("Linux: a sandboxed command runs in the sandbox's PID namespace", () => {
  const spawnOf = (command: string) => runnerSpawn({ policy: { kind: 'held', revision: 1, network: { kind: 'blocked' } }, command, folders: { cwd: dir, writable: [dir], readOnly: [] }, platform: 'linux', env: process.env, helper: undefined }).program!

  it('a program that left its session (setsid) ends when the command exits', async () => {
    // Inside the namespace a pid means nothing outside: the program says it is alive through a file it keeps touching.
    const beat = join(dir, 'beat')
    const command = `setsid sh -c 'while true; do date +%s%N > ${beat}; sleep 0.1; done' >/dev/null 2>&1 < /dev/null & sleep 1; exit 0`
    const job = run(command, spawnOf(command))
    await until(() => job.ended() !== undefined)
    expect(job.ended()!.end).toEqual({ kind: 'exit', code: 0 })
    const last = readFileSync(beat, 'utf8')
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(readFileSync(beat, 'utf8')).toBe(last)
  })
})

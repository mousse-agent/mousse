/**
 * Harmless probes of Mousse's command runner for bots' background commands (docs/plans/bot-command-runner.md) on the
 * computer it runs on: a live start, a detached program after the command ends, a symlinked folder, fake secrets (in the
 * service's environment and in the home folder), public HTTPS, and this computer's loopback. Each row runs a real command
 * the way the engine starts one (`runnerSpawn`, `BotWatchers`, `lockedEnv`) and asserts only what this platform's route
 * claims; what it does not claim is printed, not asserted. Only with MOUSSE_LIVE_BOT_RUNNER=1: public HTTPS needs the
 * internet. No account, sign-in or real secret is used.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { findBotRunnerHelper, runnerLifetime, runnerSpawn } from '../../src/mms/bots/sandbox/commandRunner'
import { probeMousseRunner } from '../../src/mms/bots/sandbox/mousseRunner'
import { BotWatchers, type WatcherEnd } from '../../src/mms/bots/watchers'
import { lockedEnv } from '../../src/mms/harness/env'
import type { BotSandboxGivenNetwork, BotSandboxPolicy } from '../../src/shared/bots/personal/sandbox'

const live = process.env.MOUSSE_LIVE_BOT_RUNNER === '1'
const platform = process.platform
const windows = platform === 'win32'
const found: Record<string, string> = {}

let root: string
let files: string
let linked: string
let outside: string
let secretFile: string
let server: Server
let port = 0

beforeAll(async () => {
  if (!live) return
  // The home folder holds the bot's folders, as Mousse's data does; the fake secret sits beside them.
  root = mkdtempSync(join(homedir(), '.mousse-runner-probe-'))
  files = join(root, 'files')
  mkdirSync(files)
  // The bot's files folder named through a symbolic link (a junction on Windows), as a profile on a linked drive is.
  linked = join(root, 'linked-files')
  symlinkSync(files, linked, windows ? 'junction' : 'dir')
  outside = join(root, 'outside')
  mkdirSync(outside)
  secretFile = join(root, 'fake-secret.txt')
  writeFileSync(secretFile, 'FAKE-SECRET-not-real')
  server = createServer((_req, res) => res.end('loopback-ok'))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as { port: number }).port
})
afterAll(async () => {
  if (!live) return
  await new Promise((resolve) => server.close(resolve))
  rmSync(root, { recursive: true, force: true })
  const report = `bot runner probe on ${platform}:\n${Object.entries(found).map(([key, value]) => `  ${key}: ${value}`).join('\n')}\n`
  // Where to keep what was found (MOUSSE_LIVE_BOT_RUNNER_OUT), besides the test's own output.
  if (process.env.MOUSSE_LIVE_BOT_RUNNER_OUT) writeFileSync(process.env.MOUSSE_LIVE_BOT_RUNNER_OUT, report)
  console.log(report)
})

/** Runs `command` as the engine starts a background command under `policy`; how it ended and what it printed. */
async function run(command: string, policy: Extract<BotSandboxPolicy, { kind: 'open' | 'held' }>, cwd = linked, ms = 30_000): Promise<{ end: WatcherEnd; tail: string }> {
  const scratch = join(root, `scratch-${Math.random().toString(16).slice(2)}`)
  mkdirSync(join(scratch, 'tmp'), { recursive: true })
  const env = lockedEnv({ platform, base: { ...process.env, ANTHROPIC_API_KEY: 'sk-ant-FAKE', MOUSSE_PROBE_TOKEN: 'FAKE-TOKEN' }, driver: 'pi', credential: 'api_key', scratch })
  const program = runnerSpawn({ policy, command, folders: { cwd, writable: [cwd, scratch], readOnly: [] }, platform, env: process.env, helper: findBotRunnerHelper() }).program
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out: ${command}`)), ms)
    const watchers = new BotWatchers({ onEnd: (_spec, end, tail) => { clearTimeout(timer); resolve({ end, tail }) } })
    watchers.start({ id: `rem_${Math.random().toString(16).slice(2)}`, botId: 'probe', title: 'probe', command, limitMs: ms, cwd, env, ...(program ? { program } : {}) })
  })
}

const OPEN = { kind: 'open', revision: 1 } as const
const held = (network: BotSandboxGivenNetwork['kind']) => ({ kind: 'held', revision: 1, network: { kind: network } }) as const
const curl = windows ? 'curl.exe' : 'curl'
const status = (url: string) => `${curl} -sS -m 10 -o ${windows ? 'NUL' : '/dev/null'} -w "%{http_code}" ${url}`
const printEnv = windows ? 'set' : 'env'
const cat = (path: string) => (windows ? `type "${path}"` : `cat '${path}'`)
const write = (path: string) => (windows ? `echo x> "${path}"` : `echo x > '${path}'`)

describe.runIf(live)(`bot runner probes on ${platform}`, () => {
  it('reports what the runner can hold here', async () => {
    const network = await probeMousseRunner({ platform, env: process.env, network: { kind: 'blocked' } })
    found['sandbox (held)'] = network ? `unavailable: ${network.reason}${network.detail ? ` (${network.detail.slice(0, 120)})` : ''}` : 'starts'
    found['lifetime (open)'] = runnerLifetime(platform, 'open', findBotRunnerHelper())
    found['lifetime (held)'] = network ? 'n/a' : runnerLifetime(platform, 'held', undefined)
  })

  it('live start: a command runs from the bot folder named through a link, and its exit code comes back', async () => {
    const result = await run(windows ? 'echo started& exit 3' : 'echo started; exit 3', OPEN)
    expect(result.end).toEqual({ kind: 'exit', code: 3 })
    expect(result.tail).toContain('started')
    found['live start (open)'] = 'exit 3 and its output came back'
  })

  it("fake secrets in Mousse's own environment never reach the command", async () => {
    const result = await run(printEnv, OPEN)
    expect(result.tail).not.toContain('sk-ant-FAKE')
    expect(result.tail).not.toContain('FAKE-TOKEN')
    found['fake env secrets'] = 'filtered (locked environment)'
  })

  it('open: the command reaches what the account can (claimed, so printed only)', async () => {
    const secret = await run(cat(secretFile), OPEN)
    found['open: fake secret file in home'] = secret.tail.includes('FAKE-SECRET') ? 'readable (no confinement with the sandbox off)' : 'not readable'
    const loop = await run(status(`http://127.0.0.1:${port}/`), OPEN)
    found['open: loopback'] = loop.tail.includes('200') ? 'reachable' : `not reached (${loop.tail.trim().slice(-80)})`
    const web = await run(status('https://example.com/'), OPEN)
    found['open: public HTTPS'] = web.tail.includes('200') ? 'reachable' : `not reached (${web.tail.trim().slice(-80)})`
  })

  const heldHere = !windows
  it.runIf(heldHere)('held: writes only in its folders (a linked one included), and the fake secret in home is unreadable', async () => {
    if (found['sandbox (held)'] !== 'starts') return void (found['held'] = 'skipped: sandbox unavailable')
    const inside = await run(`${write(join(linked, 'ok.txt'))} && echo wrote`, held('blocked'))
    expect(inside.tail).toContain('wrote')
    expect(existsSync(join(realpathSync(files), 'ok.txt'))).toBe(true)
    found['held: write in linked bot folder'] = 'allowed'
    const out = await run(`${write(join(outside, 'no.txt'))} && echo wrote`, held('blocked'))
    expect(existsSync(join(outside, 'no.txt'))).toBe(false)
    found['held: write outside its folders'] = `denied (${out.tail.trim().slice(-80)})`
    const secret = await run(`${cat(secretFile)} || echo unreadable`, held('blocked'))
    expect(secret.tail).not.toContain('FAKE-SECRET')
    found['held: fake secret file in home'] = 'unreadable'
  })

  it.runIf(heldHere)('held, network blocked: no public HTTPS and no loopback; Direct: both (claimed: Direct is this computer\'s network)', async () => {
    if (found['sandbox (held)'] !== 'starts') return
    const web = await run(status('https://example.com/'), held('blocked'))
    expect(web.tail).not.toMatch(/\b200\b/)
    found['held blocked: public HTTPS'] = 'denied'
    const loop = await run(status(`http://127.0.0.1:${port}/`), held('blocked'))
    expect(loop.tail).not.toMatch(/\b200\b/)
    found['held blocked: loopback'] = 'denied'
    const direct = await run(status('https://example.com/'), held('direct'))
    found['held direct: public HTTPS'] = direct.tail.includes('200') ? 'reachable' : `not reached (${direct.tail.trim().slice(-80)})`
    const directLoop = await run(status(`http://127.0.0.1:${port}/`), held('direct'))
    found['held direct: loopback'] = directLoop.tail.includes('200') ? 'reachable (Direct includes this computer)' : `not reached (${directLoop.tail.trim().slice(-80)})`
    found['held public web'] = 'not offered by the runner yet (network_mode unavailable)'
  })

  it('a program the command detaches: ended with it, or left running (printed per route)', async () => {
    const node = process.execPath
    const policies = windows || found['sandbox (held)'] !== 'starts' ? [['open', OPEN] as const] : [['open', OPEN] as const, ['held', held('blocked')] as const]
    for (const [name, policy] of policies) {
      // Its own heartbeat and stop file per row, so one row's stop never ends the next row's program.
      const beat = join(files, `beat-${name}-${Math.random().toString(16).slice(2)}`)
      const script = `${beat}.js`
      // It stops by itself once its stop file shows, so a survivor this probe leaves never outlives the probe.
      writeFileSync(script, `const fs=require('fs'),f=${JSON.stringify(beat)};setInterval(()=>{if(fs.existsSync(f+'.stop'))process.exit(0);fs.writeFileSync(f,String(Date.now()))},100)`)
      // Detached as a daemon would: its own session (Unix) or `start /b` (Windows), output elsewhere. On Unix the
      // system's Perl, which a held command can run (Node may live in the hidden home folder).
      const perl = `exit if fork; POSIX::setsid(); open STDIN,"</dev/null"; open STDOUT,">/dev/null"; open STDERR,">/dev/null"; my $f=shift; my $n=0; until (-e "$f.stop") { open my $h,">",$f; print $h $n++; close $h; select undef,undef,undef,0.1 }`
      const command = windows ? `start "" /b "${node}" "${script}" >nul 2>&1 & ping -n 2 127.0.0.1 >nul & exit 0`
        : `/usr/bin/perl -MPOSIX -e '${perl}' '${beat}'; sleep 1; exit 0`
      const started = await run(command, policy, files)
      // A program that never started proves nothing about its end.
      if (!existsSync(beat)) {
        found[`detached program after exit (${name})`] = `did not start (${started.tail.trim().slice(-80)})`
        continue
      }
      await new Promise((resolve) => setTimeout(resolve, 400))
      const first = existsSync(beat) ? readFileSync(beat, 'utf8') : ''
      await new Promise((resolve) => setTimeout(resolve, 800))
      const later = existsSync(beat) ? readFileSync(beat, 'utf8') : ''
      const survived = Boolean(later) && later !== first
      found[`detached program after exit (${name})`] = survived ? 'still running' : 'ended'
      const claimed = runnerLifetime(platform, policy.kind, findBotRunnerHelper())
      if (claimed === 'job_object' || claimed === 'pid_namespace') expect(survived).toBe(false)
      if (survived) {
        // A survivor is this probe's own: its stop file ends it.
        writeFileSync(`${beat}.stop`, '')
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
    }
  })
})

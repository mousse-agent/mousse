/**
 * Claude Code's adapter for the bot sandbox resolver (`claudeSandboxSupport`, docs/plans/bot-sandbox-setting.md,
 * "Detection"): what the probe finds on each kind of computer, read with the entry's own PATH only, and what Claude
 * Code's own words about a sandbox that did not start are read as (`claudeSandboxStartFailure`). The probe's programs
 * are injected; the real bubblewrap and Seatbelt starts are checked by hand (see the PR).
 */
import { describe, expect, it, vi } from 'vitest'
import { CLAUDE_WSL_WINDOWS_DRIVE, claudeSandboxStartFailure, claudeSandboxSupport, windowsDriveMounted } from '../../../src/mms/bots/sandbox/claudeSupport'
import { forgetChosenBubblewrap, type LinuxSandboxHelpers } from '../../../src/mms/bots/sandbox/linuxHelpers'
import type { ProbeRun } from '../../../src/mms/bots/sandbox/probe'
import { claudeCodeDriver } from '../../../src/mms/harness/drivers/claudeCode'
import { decodeInstanceConfig } from '../../../src/mms/harness/driver'
import { instanceEnv } from '../../../src/mms/harness/env'
import type { BotSandboxGivenNetwork } from '../../../src/shared/bots/personal/sandbox'

const BLOCKED: BotSandboxGivenNetwork = { kind: 'blocked' }
const OPEN: BotSandboxGivenNetwork = { kind: 'public' }

/** A Linux computer whose PATH is `/usr/bin` and whose programs are `files`. */
function linux(files: string[], options: { run?: ProbeRun | ((program: string) => ProbeRun); wsl1?: boolean; proxy?: () => Promise<unknown>; windowsDrive?: boolean; helpers?: LinuxSandboxHelpers; restricted?: boolean } = {}) {
  const run = vi.fn(async (program: string, _args: readonly string[]) => (typeof options.run === 'function' ? options.run(program) : options.run) ?? { code: 0, output: '' })
  const proxy = vi.fn(options.proxy ?? (async () => ({ port: 4242 })))
  const support = claudeSandboxSupport({
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    run,
    wsl1: () => options.wsl1 === true,
    windowsDrive: () => options.windowsDrive === true,
    isFile: (path) => files.includes(path.replace(/\\/g, '/')),
    proxy,
    helpers: options.helpers ?? {},
    restricted: () => options.restricted === true
  })
  return { support, run, proxy }
}

describe('claudeSandboxSupport: what a probe finds', () => {
  const rows: Array<{ name: string; files: string[]; network: BotSandboxGivenNetwork; run?: ProbeRun; wsl1?: boolean; windowsDrive?: boolean; proxy?: () => Promise<unknown>; expected: Record<string, unknown> | undefined; started?: boolean; proxied?: boolean }> = [
    { name: 'WSL 1', files: ['/usr/bin/bwrap', '/usr/bin/socat'], network: BLOCKED, wsl1: true, expected: { reason: 'wsl1', provider: 'Claude Code', repair: 'none' }, started: false },
    // WSL 2 with a Windows drive mounted: Claude Code's sandbox fails every command there (checked by hand).
    { name: 'WSL 2 with a Windows drive mounted', files: ['/usr/bin/bwrap', '/usr/bin/socat'], network: OPEN, windowsDrive: true, expected: { reason: 'start_failed', detail: CLAUDE_WSL_WINDOWS_DRIVE }, started: false, proxied: false },
    { name: 'no socat', files: ['/usr/bin/bwrap'], network: BLOCKED, expected: { reason: 'missing_packages', missing: ['socat'], repair: 'install' }, started: false },
    { name: 'no bubblewrap', files: ['/usr/bin/socat'], network: BLOCKED, expected: { reason: 'missing_packages', missing: ['bubblewrap'], repair: 'install' }, started: false },
    { name: 'neither', files: [], network: OPEN, expected: { reason: 'missing_packages', missing: ['socat', 'bubblewrap'], repair: 'install' }, started: false, proxied: false },
    // Found only outside the command's own PATH (where Mousse looks for programs, but the child never does).
    { name: 'bubblewrap only in another folder', files: ['/opt/extra/bwrap', '/usr/bin/socat'], network: BLOCKED, expected: { reason: 'missing_packages', missing: ['bubblewrap'] }, started: false },
    { name: 'user namespaces refused', files: ['/usr/bin/bwrap', '/usr/bin/socat'], network: BLOCKED, run: { code: 1, output: 'bwrap: setting up uid map: Permission denied' }, expected: { reason: 'userns_blocked', repair: 'none' }, started: true },
    { name: 'bubblewrap fails otherwise', files: ['/usr/bin/bwrap', '/usr/bin/socat'], network: BLOCKED, run: { code: 1, output: 'bwrap: Can\'t mount proc on /newroot/proc: Invalid argument' }, expected: { reason: 'start_failed', detail: expect.stringContaining('mount proc') }, started: true },
    { name: 'starts, network blocked', files: ['/usr/bin/bwrap', '/usr/bin/socat'], network: BLOCKED, expected: undefined, started: true, proxied: false },
    { name: 'starts, network open', files: ['/usr/bin/bwrap', '/usr/bin/socat'], network: OPEN, expected: undefined, started: true, proxied: true },
    { name: 'starts, but the proxy does not', files: ['/usr/bin/bwrap', '/usr/bin/socat'], network: OPEN, proxy: async () => { throw new Error('EACCES') }, expected: { reason: 'start_failed', detail: expect.stringContaining('EACCES') }, started: true, proxied: true }
  ]
  for (const row of rows) {
    it(`Linux, ${row.name}`, async () => {
      const { support, run, proxy } = linux(row.files, row)
      expect(support.unsupported?.(row.network)).toBeUndefined()
      const found = await support.probe(row.network)
      if (row.expected) expect(found).toMatchObject({ provider: 'Claude Code', ...row.expected })
      else expect(found).toBeUndefined()
      if (row.started !== undefined) expect(run.mock.calls.length > 0).toBe(row.started)
      if (row.started) {
        // The bubblewrap on the command's PATH, with a network namespace of its own, as Claude Code's sandbox always has.
        expect(run.mock.calls[0]![0].replace(/\\/g, '/')).toBe('/usr/bin/bwrap')
        expect(run.mock.calls[0]![1].includes('--unshare-net')).toBe(true)
      }
      if (row.proxied !== undefined) expect(proxy.mock.calls.length > 0).toBe(row.proxied)
    })
  }

  const SHIPPED: LinuxSandboxHelpers = { bwrap: '/opt/Mousse/resources/sandbox-helpers/bwrap/bwrap', socat: '/opt/Mousse/resources/sandbox-helpers/socat/socat' }
  const NAMESPACES_REFUSED: ProbeRun = { code: 1, output: 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted' }
  const programs = (run: ReturnType<typeof linux>['run']) => run.mock.calls.map(([program]) => program.replace(/\\/g, '/'))

  it("Linux with the helpers Mousse ships and none of the system's: nothing to install, the shipped bubblewrap starts", async () => {
    forgetChosenBubblewrap()
    const { support, run } = linux([], { helpers: SHIPPED })
    expect(await support.probe(BLOCKED)).toBeUndefined()
    expect(programs(run)).toEqual([SHIPPED.bwrap])
  })

  it("Linux: the shipped bubblewrap first; when it is refused, the system's", async () => {
    forgetChosenBubblewrap()
    const { support, run } = linux(['/usr/bin/bwrap'], { helpers: SHIPPED, run: (program) => (program === SHIPPED.bwrap ? NAMESPACES_REFUSED : { code: 0, output: '' }) })
    expect(await support.probe(BLOCKED)).toBeUndefined()
    expect(programs(run)).toEqual([SHIPPED.bwrap, '/usr/bin/bwrap'])
  })

  it("Linux where AppArmor allows user namespaces only to profiled programs: the system's bubblewrap first", async () => {
    forgetChosenBubblewrap()
    const { support, run } = linux(['/usr/bin/bwrap'], { helpers: SHIPPED, restricted: true })
    expect(await support.probe(BLOCKED)).toBeUndefined()
    expect(programs(run)).toEqual(['/usr/bin/bwrap'])
  })

  it('Linux where every bubblewrap is refused: user namespaces blocked, nothing to install', async () => {
    forgetChosenBubblewrap()
    const { support, run } = linux(['/usr/bin/bwrap'], { helpers: SHIPPED, restricted: true, run: NAMESPACES_REFUSED })
    expect(await support.probe(BLOCKED)).toMatchObject({ reason: 'userns_blocked', repair: 'none' })
    expect(programs(run)).toEqual(['/usr/bin/bwrap', SHIPPED.bwrap])
  })

  it('macOS: a real Seatbelt start, and the proxy with the network open', async () => {
    const run = vi.fn(async (_program: string, _args: readonly string[]): Promise<ProbeRun> => ({ code: 0, output: '' }))
    const proxy = vi.fn(async () => ({ port: 4242 }))
    const support = claudeSandboxSupport({ platform: 'darwin', env: { PATH: '/usr/bin' }, run, proxy })
    expect(await support.probe(OPEN)).toBeUndefined()
    expect(run.mock.calls[0]![0]).toBe('/usr/bin/sandbox-exec')
    expect(proxy).toHaveBeenCalledTimes(1)
    run.mockResolvedValueOnce({ code: 71, output: 'sandbox-exec: sandbox_apply: Operation not permitted' })
    expect(await support.probe(BLOCKED)).toMatchObject({ reason: 'start_failed', provider: 'Claude Code', detail: 'sandbox-exec: sandbox_apply: Operation not permitted' })
    expect(proxy).toHaveBeenCalledTimes(1)
  })

  it('Windows has none, decided without starting anything', () => {
    const run = vi.fn()
    const support = claudeSandboxSupport({ platform: 'win32', env: { PATH: 'C:\\Windows' }, run })
    expect(support.unsupported?.(BLOCKED)).toEqual({ reason: 'unsupported_os', provider: 'Claude Code', os: 'Windows', repair: 'none' })
    expect(run).not.toHaveBeenCalled()
  })

  it('a locked entry without sandbox evidence for its version is unavailable, whatever is installed', async () => {
    const run = vi.fn(async (): Promise<ProbeRun> => ({ code: 0, output: '' }))
    const support = claudeSandboxSupport({ platform: 'linux', env: { PATH: '/usr/bin' }, run, wsl1: () => false, isFile: () => true, lockedEvidence: async () => false })
    expect(await support.probe(BLOCKED)).toEqual({ reason: 'start_failed', provider: 'Claude Code', repair: 'none', detail: 'no evidence for this Claude Code version' })
    expect(run).not.toHaveBeenCalled()
  })

  it('reach and key: what a held command reaches here, and a new PATH or program probes again', () => {
    expect(claudeSandboxSupport({ platform: 'linux', env: { PATH: '/usr/bin' } }).reach(OPEN)).toEqual({ reads: 0, writes: 0, network: true, publicOnly: true, sharedTemp: true })
    expect(claudeSandboxSupport({ platform: 'darwin', env: { PATH: '/usr/bin' } }).reach(BLOCKED)).toEqual({ reads: 1, writes: 0, network: false, publicOnly: true })
    const keys = new Set([
      claudeSandboxSupport({ platform: 'linux', env: { PATH: '/usr/bin' } }).key,
      claudeSandboxSupport({ platform: 'linux', env: { PATH: '/usr/bin:/usr/local/bin' } }).key,
      claudeSandboxSupport({ platform: 'linux', env: { PATH: '/usr/bin' }, cliPath: '/opt/claude' }).key
    ])
    expect(keys.size).toBe(3)
  })

  it('the Claude Code driver gives it for its entries, a locked one with its evidence', async () => {
    const env = instanceEnv({ instanceId: 'claude-locked', driver: 'claude', configRevision: 1, home: '/mousse/harness/claude-locked/home', searchPath: [], base: { PATH: '/usr/bin' } })
    const windows = claudeCodeDriver({ platform: 'win32' }).botSandbox!(decodeInstanceConfig({ home: 'default' }, { privateHome: true }), env, 'claude')
    expect(windows.runtime).toBe('claude')
    expect(windows.unsupported?.(BLOCKED)).toMatchObject({ reason: 'unsupported_os', os: 'Windows' })
    // A locked entry whose runtime is not bound has no evidence to show: its commands can't be held.
    const locked = claudeCodeDriver({ platform: 'linux', evidence: [] }).botSandbox!(decodeInstanceConfig({ home: 'private', profile: 'locked' }, { privateHome: true }), env, 'claude-locked')
    expect(await locked.probe(BLOCKED)).toMatchObject({ reason: 'start_failed', detail: 'no evidence for this Claude Code version' })
  })
})

describe('windowsDriveMounted', () => {
  it('reads WSL\'s Windows drives from /proc/mounts, and nothing else', () => {
    expect(windowsDriveMounted(() => 'C:\\ /mnt/c 9p rw,noatime,aname=drvfs;path=C:\\;uid=1000;gid=1000 0 0\n')).toBe(true)
    expect(windowsDriveMounted(() => 'drvfs /mnt/d drvfs rw,noatime 0 0\n')).toBe(true)
    expect(windowsDriveMounted(() => '/dev/sdc / ext4 rw,relatime 0 0\nnone /mnt/wslg tmpfs rw 0 0\nproc /proc proc rw 0 0\n')).toBe(false)
    expect(windowsDriveMounted(() => { throw new Error('ENOENT') })).toBe(false)
  })
})

describe('claudeSandboxStartFailure: Claude Code\'s words for a sandbox that did not start', () => {
  const rows: Array<[platform: NodeJS.Platform, text: string, expected: Record<string, unknown> | undefined]> = [
    ['linux', 'Error: sandbox required but unavailable: socat not installed\n  sandbox.failIfUnavailable is set — refusing to start without a working sandbox.', { reason: 'missing_packages', missing: ['socat'], repair: 'install' }],
    ['linux', 'Claude Code said: Error: sandbox required but unavailable: bubblewrap (bwrap) not installed, socat not installed', { reason: 'missing_packages', missing: ['socat', 'bubblewrap'] }],
    ['linux', 'bwrap: setting up uid map: Permission denied', { reason: 'userns_blocked' }],
    // What the pinned Claude Code returned for every command on WSL 2 with C: mounted (a live run).
    // The card names the Windows drive as the reason, with the folder in Windows' own spelling.
    ['linux', "Exit code 1\nbwrap: Can't mkdir /mnt/c/Program Files/ClaudeCode: Permission denied", { reason: 'start_failed', detail: expect.stringContaining('while a Windows drive is mounted: it tries to create folders on the drive, such as C:\\Program Files\\ClaudeCode (') }],
    // Claude Code's subprocess scrub at its start, with no bubblewrap or with an unusable one (2.1.291's words).
    ['linux', 'Error: bubblewrap is required for subprocess env scrubbing and isolation. Install with: sudo apt-get install -y bubblewrap, set sandbox.bwrapPath in managed settings, or set CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0 to disable (loses subprocess isolation).', { reason: 'missing_packages', missing: ['bubblewrap'], repair: 'install' }],
    ['linux', 'Error: sandbox.bwrapPath is set to /opt/bwrap but it is not an executable file. Fix the path in managed settings, or set CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0 to disable (loses subprocess isolation).', { reason: 'start_failed', detail: expect.stringContaining('/opt/bwrap') }],
    ['linux', 'Sandbox is required but failed to initialize: sandbox dependencies are missing: socat not installed. Restart to retry.', { reason: 'missing_packages', missing: ['socat'] }],
    ['linux', 'Sandbox is required but failed to initialize: network bridge did not start. Restart to retry.', { reason: 'start_failed', detail: expect.stringContaining('failed to initialize') }],
    ['darwin', 'sandbox-exec: sandbox_apply: Operation not permitted', { reason: 'start_failed', detail: 'sandbox-exec: sandbox_apply: Operation not permitted' }],
    ['darwin', 'Error: sandbox required but unavailable: sandbox-exec not found', { reason: 'start_failed' }],
    // A command's own failures are never the sandbox's.
    ['linux', 'gh: To get started with GitHub CLI, please run:  gh auth login', undefined],
    ['linux', 'curl: (6) Could not resolve host: api.github.com', undefined],
    ['darwin', "fatal: unable to access 'https://github.com/mousse-agent/mousse/': The requested URL returned error: 403", undefined],
    ['linux', 'make: *** [build] Error 2', undefined]
  ]
  for (const [platform, text, expected] of rows) {
    it(`${platform}: ${text.slice(0, 60)}`, () => {
      const found = claudeSandboxStartFailure(text, platform)
      if (expected) expect(found).toMatchObject({ provider: 'Claude Code', ...expected })
      else expect(found).toBeUndefined()
    })
  }
})

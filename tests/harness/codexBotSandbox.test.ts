/**
 * How Codex holds a bot's commands on this computer, for the bot sandbox resolver (`codexBotSandboxSupport`): what a
 * probe starts and how its result is read, what can't be offered without starting anything, and which command output
 * means the sandbox itself failed to start (`codexSandboxStartFailure`), never a command's own failure.
 *
 * Set `MOUSSE_CODEX_SANDBOX_BINARY` to a Codex executable (the pinned 0.162.1) to probe its real sandbox here as well.
 */
import { botSandboxReasonText } from '../../src/shared/bots/personal/sandbox'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { describe, expect, it } from 'vitest'
import { codexBotSandboxSupport, codexSandboxProbeArgs, codexSandboxStartFailure, codexWindowsSandboxMode, type CodexSandboxProgram } from '../../src/mms/harness/vendors/codex/botSandbox'
import { CODEX_BOT_PROFILE, codexBotShellEnvironment } from '../../src/mms/harness/vendors/codex/childPolicy'
import { codexConfigArgs } from '../../src/mms/harness/vendors/codex/CodexAppServerClient'
import type { ProbeRun } from '../../src/mms/bots/sandbox/probe'
import { lockedEnv } from '../../src/mms/harness/env'
import { codexDriver } from '../../src/mms/harness/drivers/codex'
import type { DriverContext } from '../../src/mms/harness/driver'
import type { InstanceEnv } from '../../src/mms/harness/env'
import type { CodexProviderService } from '../../src/mms/harness/vendors/codex/CodexProviderService'

const program: CodexSandboxProgram = { launch: { path: '/opt/codex/bin/codex', command: '/opt/codex/bin/codex', args: [] }, env: { PATH: '/usr/bin', CODEX_HOME: '/home/me/.codex' }, args: [], codexPackage: '/opt/codex' }

/** A probe runner that answers `result`, keeping what it was asked to start and whether its folder existed then. */
function runner(result: ProbeRun) {
  const calls: Array<{ program: string; args: readonly string[]; env: NodeJS.ProcessEnv; dirExisted: boolean }> = []
  const run = async (command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<ProbeRun> => {
    const dir = args[args.indexOf('-C') + 1]!
    calls.push({ program: command, args, env, dirExisted: existsSync(dir) })
    return result
  }
  return { run, calls }
}

describe("Codex's sandbox for a bot's commands, as the resolver reads it", () => {
  it('a probe starts a harmless command through the entry\'s own Codex, under a profile like the bot\'s, with the network as set, in a folder of its own removed afterwards', async () => {
    const { run, calls } = runner({ code: 0, output: '' })
    const support = codexBotSandboxSupport({ platform: 'linux', program, run })
    expect(await support.probe({ kind: 'direct' })).toBeUndefined()
    expect(await support.probe({ kind: 'blocked' })).toBeUndefined()
    const [open, blocked] = calls
    expect(open).toMatchObject({ program: '/opt/codex/bin/codex', env: program.env, dirExisted: true })
    const dir = open!.args[open!.args.indexOf('-C') + 1]!
    expect(existsSync(dir)).toBe(false)
    expect(open!.args.slice(0, 3)).toEqual(['sandbox', '-P', CODEX_BOT_PROFILE])
    expect(open!.args.slice(open!.args.indexOf('--'))).toEqual(['--', 'true'])
    const profile = open!.args[open!.args.indexOf('-c') + 1]!
    expect(profile).toContain('":minimal" = "read"')
    expect(profile).toContain('"/opt/codex" = "read"')
    expect(profile).toContain('":root" = "deny"')
    expect(profile).toContain(`${JSON.stringify(dir)} = "write"`)
    expect(profile).toContain('"enabled" = true')
    expect(blocked!.args[blocked!.args.indexOf('-c') + 1]).toContain('"enabled" = false')
  })

  it.each([
    ['linux', 'bwrap: setting up uid map: Permission denied', { reason: 'userns_blocked' }],
    ['linux', "thread 'main' panicked: failed to exec bundled bubblewrap /opt/codex/codex-resources/bwrap: Permission denied", { reason: 'start_failed' }],
    ['darwin', 'sandbox-exec: sandbox_apply: Operation not permitted', { reason: 'start_failed', detail: 'sandbox-exec: sandbox_apply: Operation not permitted' }],
    ['win32', 'windows sandbox failed: runner failed during SpawnChild', { reason: 'start_failed' }]
  ] as const)('a probe that fails on %s is unavailable, with what it printed: %s', async (platform, output, expected) => {
    const support = codexBotSandboxSupport({ platform, program, run: runner({ code: 1, output }).run, readConfig: () => '[windows]\nsandbox = "elevated"\n' })
    expect(await support.probe({ kind: 'blocked' })).toMatchObject({ provider: 'Codex', repair: 'none', ...expected })
  })

  it("on Windows the network can be blocked only by Codex's elevated sandbox: the ordinary one only points proxy variables at nowhere", async () => {
    const { run, calls } = runner({ code: 0, output: '' })
    const ordinary = codexBotSandboxSupport({ platform: 'win32', program, run, readConfig: () => undefined })
    expect(await ordinary.probe({ kind: 'blocked' })).toEqual({ reason: 'network_mode', provider: 'Codex', network: 'blocked', repair: 'none' })
    expect(calls).toEqual([])
    expect(await ordinary.probe({ kind: 'direct' })).toBeUndefined()
    expect(calls[0]!.args.slice(calls[0]!.args.indexOf('--'))).toEqual(['--', 'cmd.exe', '/d', '/c', 'exit 0'])
    expect(calls[0]!.args[calls[0]!.args.indexOf('-c') + 1]).toContain('":root" = "read"')
    const elevated = codexBotSandboxSupport({ platform: 'win32', program, run, readConfig: () => '[windows]\nsandbox = "elevated"\n' })
    expect(await elevated.probe({ kind: 'blocked' })).toBeUndefined()
  })

  it("reads the app-server's own config overrides as its launch passes them: config.toml's elevated sandbox an entry's -c turns off holds no block, and the probe runs under the same overrides", async () => {
    const { run, calls } = runner({ code: 0, output: '' })
    const elevatedFile = () => '[windows]\nsandbox = "elevated"\n'
    const turnedOff = { ...program, args: ['--listen', 'stdio://', '-c', 'windows.sandbox="unelevated"'] }
    expect(await codexBotSandboxSupport({ platform: 'win32', program: turnedOff, run, readConfig: elevatedFile }).probe({ kind: 'blocked' })).toMatchObject({ reason: 'network_mode' })
    const turnedOn = { ...program, args: ['-c', 'model="gpt-x"', '--config', 'windows.sandbox="elevated"'] }
    expect(await codexBotSandboxSupport({ platform: 'win32', program: turnedOn, run, readConfig: () => undefined }).probe({ kind: 'blocked' })).toBeUndefined()
    // The entry's overrides come before the profile's, so the probe loads the config a bot's commands run under; a flag
    // only the app-server takes (`--listen`) is left out.
    expect(calls[0]!.args.slice(0, 6)).toEqual(['sandbox', '-c', 'model="gpt-x"', '-c', 'windows.sandbox="elevated"', '-P'])
    // A change of the overrides probes again.
    expect(codexBotSandboxSupport({ platform: 'win32', program: turnedOff }).key).not.toBe(codexBotSandboxSupport({ platform: 'win32', program }).key)
  })

  const ELEVATED = '[windows]\nsandbox = "elevated"\n'
  it.each([
    [ELEVATED, [], 'elevated'],
    ['[windows]\nsandbox = "unelevated"\n', [], 'unelevated'],
    ['[features]\nelevated_windows_sandbox = true\n', [], 'elevated'],
    ['[windows]\nsandbox = "unelevated"\n[features]\nelevated_windows_sandbox = true\n', [], 'unelevated'],
    ['model = "gpt-x"\n', [], 'unelevated'],
    ['not toml [', [], 'unelevated'],
    [undefined, [], 'unelevated'],
    // The app-server's own overrides, read as Codex reads a -c (TOML, else the text itself); a later one wins.
    [ELEVATED, ['-c', 'windows.sandbox="unelevated"'], 'unelevated'],
    [undefined, ['-c', 'windows.sandbox=elevated'], 'elevated'],
    [undefined, ['--config=windows.sandbox="elevated"'], 'elevated'],
    [undefined, ['-cwindows.sandbox="elevated"'], 'elevated'],
    [undefined, ['-c', 'windows={ sandbox = "elevated" }'], 'elevated'],
    [undefined, ['-c', 'features.elevated_windows_sandbox=true'], 'elevated'],
    [undefined, ['--enable', 'elevated_windows_sandbox'], 'elevated'],
    // Codex applies --enable, then --disable, after every -c, wherever they stand.
    [undefined, ['--enable', 'elevated_windows_sandbox', '-c', 'features.elevated_windows_sandbox=false'], 'elevated'],
    [undefined, ['--disable', 'elevated_windows_sandbox', '--enable', 'elevated_windows_sandbox'], 'unelevated'],
    [ELEVATED, ['-c', 'windows.sandbox="unelevated"', '-c', 'windows.sandbox="elevated"'], 'elevated'],
    ['not toml [', ['-c', 'windows.sandbox="elevated"'], 'unelevated']
  ] as const)('the Windows sandbox an entry runs, from its config.toml and its app-server arguments %#', (text, args, mode) => {
    const read: string[] = []
    expect(codexWindowsSandboxMode({ CODEX_HOME: 'C:\\codex-home' }, args, (path) => (read.push(path), text))).toBe(mode)
    expect(read).toEqual([expect.stringMatching(/codex-home[\\/]config\.toml$/)])
  })

  it('without starting anything: no sandbox on another system, nothing to start without Codex, none on Windows (where a failed command would run again outside it); how far a held command reaches', () => {
    expect(codexBotSandboxSupport({ platform: 'aix', program }).unsupported!({ kind: 'blocked' })).toMatchObject({ reason: 'unsupported_os', provider: 'Codex' })
    const onWindows = codexBotSandboxSupport({ platform: 'win32', program }).unsupported!({ kind: 'direct' })
    expect(onWindows).toMatchObject({ reason: 'unsandboxed_retry', provider: 'Codex', repair: 'none' })
    expect(botSandboxReasonText(onWindows!)).toBe("Codex can't keep a failed command from running again outside the sandbox on Windows.")
    expect(codexBotSandboxSupport({ platform: 'linux', program: undefined }).unsupported!({ kind: 'blocked' })).toMatchObject({ reason: 'start_failed', provider: 'Codex' })
    expect(codexBotSandboxSupport({ platform: 'darwin', program }).unsupported!({ kind: 'direct' })).toBeUndefined()
    expect(codexBotSandboxSupport({ platform: 'linux', program }).reach({ kind: 'direct' })).toEqual({ reads: 0, writes: 0, network: true })
    expect(codexBotSandboxSupport({ platform: 'darwin', program }).reach({ kind: 'blocked' })).toEqual({ reads: 0, writes: 0, network: false })
    const windows = codexBotSandboxSupport({ platform: 'win32', program })
    expect(windows.reach({ kind: 'blocked' })).toEqual({ reads: 3, writes: 0, network: false })
    expect(windows.readsAll).toBe(true)
    expect(codexBotSandboxSupport({ platform: 'linux', program }).readsAll).toBeUndefined()
    // Another program or PATH probes again.
    expect(codexBotSandboxSupport({ platform: 'linux', program }).key).not.toBe(codexBotSandboxSupport({ platform: 'linux', program: { ...program, env: { ...program.env, PATH: '/usr/local/bin' } } }).key)
  })
})

describe("the Codex driver's sandbox for an entry", () => {
  it("probes the Codex the entry's runtime would start now; an entry with no runtime has nothing to start", async () => {
    const service = {
      vendorMirror: () => ({ fields: [], read: () => 'unreadable', write: () => {}, exists: () => false }),
      botSandboxProgram: () => program
    } as unknown as CodexProviderService
    const driver = codexDriver({ builtIn: () => service, platform: 'linux' })
    driver.create({ builtIn: true, instanceId: 'codex', config: {} } as unknown as DriverContext)
    const support = driver.botSandbox!({}, {} as InstanceEnv, 'codex')
    expect(support.runtime).toBe('codex')
    expect(support.unsupported!({ kind: 'direct' })).toBeUndefined()
    expect(support.key).toContain('/opt/codex/bin/codex')
    expect(driver.botSandbox!({}, {} as InstanceEnv, 'codex:other').unsupported!({ kind: 'direct' })).toMatchObject({ reason: 'start_failed' })
  })
})

describe("Codex's sandbox with the owner's Codex command rules", () => {
  it('is unavailable while a rules file has a rule, with the plain reason; once it is gone, it can start again', () => {
    let rules: string[] = ['/home/me/.codex/rules/default.rules']
    const program = { launch: { command: '/opt/codex/bin/codex', args: [] }, env: { PATH: '/usr/bin' }, args: [], rules: () => rules }
    const support = codexBotSandboxSupport({ platform: 'linux', program })
    const unavailable = support.unsupported!({ kind: 'direct' })
    expect(unavailable).toMatchObject({ reason: 'command_rules', provider: 'Codex', repair: 'none' })
    expect(botSandboxReasonText(unavailable!)).toBe("Codex can't keep commands in the sandbox while you have Codex command rules.")
    rules = []
    expect(support.unsupported!({ kind: 'direct' })).toBeUndefined()
  })
})

describe("a bot's command that shows Codex's sandbox failed to start, and one that only failed on its own", () => {
  it.each([
    // The sandbox didn't start.
    ['linux', 'bwrap: setting up uid map: Permission denied', 'userns_blocked'],
    ['linux', 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted', 'userns_blocked'],
    ['linux', 'bwrap: Creating new namespace failed: No space left on device', 'userns_blocked'],
    ['linux', "bwrap: Can't mount proc on /newroot/proc: Operation not permitted", 'userns_blocked'],
    ['linux', 'bwrap: execvp /opt/codex/bin/codex: No such file or directory', 'start_failed'],
    ['linux', "thread 'main' panicked at linux-sandbox/src/linux_run_main.rs:245:13:\nerror applying Linux sandbox restrictions: Sandbox(SeccompInstall(...))", 'start_failed'],
    ['linux', "Codex's Linux sandbox uses bubblewrap, which is not supported on WSL1 because WSL1 cannot create the required user namespaces.", 'start_failed'],
    ['darwin', 'sandbox-exec: sandbox_apply: Operation not permitted', 'start_failed'],
    ['darwin', "sandbox-exec: execvp() of '/Users/me/.codex/packages/standalone/current/bin/codex' failed: Operation not permitted", 'start_failed'],
    ['win32', 'windows sandbox failed: runner failed during SpawnChild: CreateProcessAsUserW failed: 5 (Access is denied.)', 'start_failed'],
    // The command ran and failed on its own: the sandbox started.
    ['linux', 'gh: Bad credentials (HTTP 401)', undefined],
    ['linux', 'curl: (6) Could not resolve host: api.github.com', undefined],
    ['linux', "touch: cannot touch '/home/me/outside-test': Read-only file system", undefined],
    ['linux', 'bash: line 1: bwrap: command not found', undefined],
    ['darwin', "touch: /Users/me/outside-test: Operation not permitted", undefined],
    ['darwin', 'fatal: unable to access \'https://github.com/mousse-agent/mousse/\': Could not resolve host: github.com', undefined],
    ['win32', 'Access is denied.', undefined],
    ['win32', 'curl: (7) Failed to connect to api.github.com port 443 after 2055 ms: Could not connect to server', undefined]
  ] as const)('%s: %s', (platform, output, reason) => {
    const failure = codexSandboxStartFailure(output, platform)
    if (!reason) return expect(failure).toBeUndefined()
    expect(failure).toMatchObject({ reason, provider: 'Codex', repair: 'none' })
  })
})

const LIVE = process.env.MOUSSE_CODEX_SANDBOX_BINARY
describe.skipIf(!LIVE)(`the real Codex sandbox here (${LIVE ?? 'set MOUSSE_CODEX_SANDBOX_BINARY'})`, () => {
  // In a Codex home of its own: the owner's config (an elevated Windows sandbox among others) is left alone.
  it('starts with the network open', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-codex-home-'))
    try {
      const live: CodexSandboxProgram = { launch: { path: LIVE!, command: LIVE!, args: [] }, env: { ...process.env, CODEX_HOME: home }, args: [] }
      expect(await codexBotSandboxSupport({ platform: process.platform, program: live }).probe({ kind: 'direct' })).toBeUndefined()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)

  // What `codexBotShellEnvironment` gives a bot's thread, applied by the real Codex to a command it runs: the owner's
  // tokens in Codex's own environment and the owner's own `set` (both forms of its filters, and its PATH) never reach it.
  it.each([
    ['its own set', 'set = { OWNER_SECRET = "owner-value" }\n'],
    ['filters', 'set = { OWNER_SECRET = "owner-value" }\nfilters = { GH_TOKEN = "include", OWNER_SECRET = "include" }\n'],
    ['its own PATH', 'set = { OWNER_SECRET = "owner-value", PATH = "/owner-only-bin" }\n']
  ])("a bot's command gets only its filtered environment, with the owner's policy using %s", (_form, policy) => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-codex-home-'))
    const dir = mkdtempSync(join(tmpdir(), 'mousse-codex-env-'))
    try {
      writeFileSync(join(home, 'config.toml'), `[shell_environment_policy]\n${policy}`)
      const env = { ...process.env, CODEX_HOME: home, GH_TOKEN: 'gh-secret' }
      const owner = parse(policy) as Record<string, unknown>
      const shell = codexBotShellEnvironment(lockedEnv({ platform: process.platform, base: env, driver: 'codex', credential: 'unknown', scratch: dir }), owner)
      const probe = codexSandboxProbeArgs({ platform: process.platform, dir, network: { kind: 'direct' } })
      const command = process.platform === 'win32' ? ['cmd.exe', '/d', '/c', 'set'] : ['env']
      const run = spawnSync(LIVE!, ['sandbox', ...codexConfigArgs(shell), ...probe.slice(1, probe.indexOf('--')), '--', ...command], { env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
      const result = { code: run.status, output: `${run.stdout}\n${run.stderr}` }
      // Read by line starts: Windows' console wraps a long line (`PATH`), never starting a wrapped part with a name and `=`.
      const has = (name: string): boolean => new RegExp(`^${name}=`, 'mi').test(result.output)
      expect(result.code).toBe(0)
      expect(has('PATH')).toBe(true)
      expect(has('GH_TOKEN')).toBe(false)
      expect(has('OWNER_SECRET')).toBe(false)
      expect(has('CODEX_HOME')).toBe(false)
      expect(result.output).not.toContain('owner-only-bin')
    } finally {
      rmSync(home, { recursive: true, force: true })
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})

/**
 * Roll back, through the real gateway:
 * - The user's own CLI: any update a check sees (Mousse's Update, npm or WinGet in a terminal, the CLI's own updater,
 *   another computer) keeps the version it replaced; the offer is the last version that worked, else that one. Roll
 *   back runs the command for how it was installed and succeeds only when the CLI then reads that version. The "CLI"
 *   is Node printing the version in a file; its install command is a Node script writing that file (`hand-authored`).
 * - Mousse's own install: the version its last update replaced is kept on disk, and Roll back restores it in place
 *   through the runtime (`restoreInstall`), with explicit failure. The runtime here is scripted; the installers' own
 *   keep-and-restore is covered by their tests (agentInstall, codexInstallation, antigravityNativeInstall).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProviderAdapter, TurnResult } from '../../src/mms/harness/adapter'
import type { DriverRuntime, HarnessDriver } from '../../src/mms/harness/driver'
import type { HarnessGatewayEvent } from '../../src/mms/harness/gateway'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { observeHarnessSpawns } from '../../src/mms/harness/spawn'
import { WorkedVersions } from '../../src/mms/harness/workedVersions'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { PiStubAdapter } from '../support/piStub'

const homes: string[] = []
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-rollback-'))
  homes.push(dir)
  return dir
}

const device = { kind: 'device' } as const
const noop = () => {}

/**
 * A Claude entry whose version is the one in `version.txt` (else 2.1.0). `own`: the user's own CLI, Node set as its
 * executable and printing that file for `--version`. Otherwise Mousse's own install, whose runtime is given.
 */
function fixture(options: { own: true; installs?: string } | { own: false; runtime: (versionFile: string) => Partial<DriverRuntime> }) {
  const dir = home()
  const versionFile = join(dir, 'version.txt')
  // The command that installs a version, run as the entry's own executable (Node): it writes the version, or not.
  writeFileSync(join(dir, 'install.js'), (options.own ? options.installs : undefined) ?? `require('node:fs').writeFileSync(${JSON.stringify(versionFile)}, process.argv[2])`)
  const version = () => (existsSync(versionFile) ? readFileSync(versionFile, 'utf8').trim() : '2.1.0')
  const turn = { fails: false }
  const adapter: ProviderAdapter = {
    driver: 'claude',
    capabilities: new PiStubAdapter().capabilities,
    configured: () => true,
    startTurn: async (input) => {
      if (turn.fails) throw new Error('API Error: 500 Internal server error')
      return { text: 'ok', aborted: false, modelName: input.model, totalResponseTimeMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextSignature: 's', nativeMessages: [] } as unknown as TurnResult
    },
    interrupt: async () => 'not_active'
  }
  const runtime: Partial<DriverRuntime> = options.own
    ? { auth: async () => ({ state: 'signed_in' }) }
    : { managed: () => ({ path: process.execPath, version: version() }), auth: async () => ({ state: 'signed_in' }), ...options.runtime(versionFile) }
  const base = adapterDriver(adapter, { runtime })
  const driver: HarnessDriver = {
    ...base,
    ...(options.own ? { versionArgs: () => ['-e', `process.stdout.write(require('node:fs').existsSync(${JSON.stringify(versionFile)}) ? require('node:fs').readFileSync(${JSON.stringify(versionFile)}, 'utf8') : '2.1.0')`] } : {}),
    installVersionCommand: (_owner, target) => `node ${join(dir, 'install.js')} ${target}`
  }
  let stored: unknown
  let seedVersion: number | undefined
  const instances = new ProviderInstanceService({
    store: { read: () => ({ instances: stored, seedVersion }), write: (next) => { stored = next.instances; seedVersion = next.seedVersion } },
    providerAuth: { credentials: { listProviderIds: () => [] } }
  })
  const harness = testHarness({ drivers: [adapterDriver(new PiStubAdapter()), driver], instances, profileHome: dir })
  const events: HarnessGatewayEvent[] = []
  harness.instances.subscribe((event) => events.push(event))
  const runTurn = async () => {
    const binding = await harness.bind(harness.resolveStored({ instanceId: 'claude', llmProvider: '', model: 'm' }, { purpose: 'turn' }), { mode: 'agent' })
    return harness.startTurn({
      binding,
      input: { runId: 'r', attemptId: `a-${Math.random()}`, threadId: 't', cwd: null, instanceId: 'claude', model: 'm', llmProvider: 'claude-subscription', modelPinned: true, mode: 'agent', prompt: 'hi', messages: [], signal: new AbortController().signal },
      sink: { text: noop, thinking: noop, tool: noop, nativeMessages: noop, compaction: noop, retry: noop, progress: noop, usage: noop, providerRef: noop, steerAccepted: noop, providerMetrics: noop, lineEdits: noop },
      control: { drainSteer: () => undefined, heartbeat: noop },
      host: { tools: {}, context: { recoverOverflow: () => null, prepareNativeContext: () => null, nativeHistoryAfterTurn: () => '' } }
    }).result
  }
  const claude = async () => (await harness.instances.snapshots(device)).find((entry) => entry.instanceId === 'claude')!
  const ended = (operationId: string) =>
    events.find((event) => event.type === 'operation' && event.data.operationId === operationId && (event.data.phase === 'completed' || event.data.phase === 'failed'))
  /** Something other than Mousse updated the CLI; Mousse's next check sees it. */
  const updatedElsewhere = async (to: string) => {
    writeFileSync(versionFile, to)
    await harness.instances.recheck('claude')
  }
  return { dir, harness, turn, runTurn, claude, versionFile, ended, updatedElsewhere, workedFile: join(dir, 'harness', 'worked-versions.json') }
}

async function ownCli(installs?: string) {
  const setup = fixture({ own: true, ...(installs ? { installs } : {}) })
  await setup.harness.instances.configure('claude', { binaryPath: process.execPath })
  await setup.harness.instances.recheck('claude')
  return setup
}

describe("the user's own CLI", () => {
  it('an update a check sees keeps the version it replaced, with no turn needed; only an earlier version is offered', async () => {
    const { harness, claude, updatedElsewhere, workedFile } = await ownCli()
    expect((await claude()).binary).toMatchObject({ version: '2.1.0', owner: expect.not.stringMatching(/^managed$/) })
    expect((await claude()).rollback).toBeUndefined()

    // npm in a terminal, the CLI's own updater, or another computer's Settings: Mousse learns of it by checking.
    await updatedElsewhere('2.2.0')
    expect((await claude()).rollback).toEqual({ version: '2.1.0', command: expect.stringMatching(/install\.js 2\.1\.0$/) })
    // Kept for after a restart.
    expect(Object.values(JSON.parse(readFileSync(workedFile, 'utf8')).replaced)).toEqual(['2.1.0'])
    const again = new WorkedVersions(join(workedFile, '..', '..'))
    expect(again.replaced(process.execPath)).toBe('2.1.0')

    // Rolled back by hand: only newer versions are known, and those are Update's.
    await updatedElsewhere('2.1.0')
    expect((await claude()).rollback).toBeUndefined()
    harness.stop()
  })

  it('offers the last version that worked over the one an update replaced', async () => {
    const { harness, turn, runTurn, claude, updatedElsewhere } = await ownCli()
    await runTurn()
    await updatedElsewhere('2.2.0')
    // A failed turn records nothing.
    turn.fails = true
    await expect(runTurn()).rejects.toThrow(/API Error/)
    await updatedElsewhere('2.3.0')
    // 2.2.0 replaced, 2.1.0 worked last.
    expect((await claude()).rollback?.version).toBe('2.1.0')
    // A turn that works on the new version: the offer falls back to the version it replaced.
    turn.fails = false
    await runTurn()
    expect((await claude()).rollback?.version).toBe('2.2.0')
    harness.stop()
  })

  it('Roll back runs the command for that version, as an update runs, and succeeds when the CLI reads it', async () => {
    const { harness, claude, updatedElsewhere, versionFile, ended } = await ownCli()
    await updatedElsewhere('2.2.0')
    const spawned: string[][] = []
    const stops = observeHarnessSpawns((entry) => {
      if (entry.purpose === 'update') spawned.push(entry.args)
    })
    // Only the version on offer.
    await expect(harness.instances.update('claude', '2.0.0')).rejects.toMatchObject({ code: 'unsupported' })
    const started = await harness.instances.update('claude', '2.1.0')
    expect(started).toMatchObject({ instanceId: 'claude', kind: 'rollback' })
    await vi.waitFor(() => expect(ended(started.operationId)).toMatchObject({ data: { phase: 'completed' } }), { timeout: 10_000 })
    expect(spawned).toEqual([[expect.stringMatching(/install\.js$/), '2.1.0']])
    expect(readFileSync(versionFile, 'utf8')).toBe('2.1.0')
    const after = await claude()
    expect(after.binary?.version).toBe('2.1.0')
    expect(after.rollback).toBeUndefined()
    stops()
    harness.stop()
  })

  it('fails, with the command still offered, when it succeeds but the CLI then reads another version', async () => {
    // Exits 0 without changing anything, as npm does after installing under another prefix.
    const { harness, claude, updatedElsewhere, ended } = await ownCli('process.exit(0)')
    await updatedElsewhere('2.2.0')
    const started = await harness.instances.update('claude', '2.1.0')
    await vi.waitFor(() => expect(ended(started.operationId)).toBeDefined(), { timeout: 10_000 })
    const event = ended(started.operationId)
    expect(event?.type === 'operation' && event.data.phase === 'failed' && event.data.error.message).toMatch(/^Still 2\.2\.0 after /)
    expect((await claude()).rollback).toMatchObject({ version: '2.1.0', command: expect.stringMatching(/install\.js 2\.1\.0$/) })
    harness.stop()
  })
})

describe("Mousse's own install", () => {
  /** A runtime that kept one version: restoring swaps it with the installed one, unless `fails` says why not. */
  const keeping = (state: { kept?: string; fails?: string }) => (versionFile: string): Partial<DriverRuntime> => ({
    keptInstall: () => (state.kept ? { version: state.kept } : undefined),
    restoreInstall: async (onProgress) => {
      onProgress({ message: `Checking ${state.kept}` })
      if (state.fails) throw new Error(state.fails)
      const now = existsSync(versionFile) ? readFileSync(versionFile, 'utf8').trim() : '2.1.0'
      writeFileSync(versionFile, state.kept!)
      state.kept = now
    }
  })

  it('offers the version it kept and restores it in place; afterwards Update returns', async () => {
    const state: { kept?: string } = {}
    const { harness, claude, ended, versionFile } = fixture({ own: false, runtime: keeping(state) })
    expect((await claude()).rollback).toBeUndefined()
    // An update replaced 2.0.0 and kept it.
    state.kept = '2.0.0'
    expect((await claude()).rollback).toEqual({ version: '2.0.0', kept: true })
    // Only the version on offer.
    await expect(harness.instances.update('claude', '1.9.0')).rejects.toMatchObject({ code: 'unsupported' })
    const started = await harness.instances.update('claude', '2.0.0')
    expect(started).toMatchObject({ instanceId: 'claude', kind: 'rollback' })
    await vi.waitFor(() => expect(ended(started.operationId)).toMatchObject({ data: { phase: 'completed' } }), { timeout: 10_000 })
    expect(readFileSync(versionFile, 'utf8')).toBe('2.0.0')
    // The check after it reads the version that runs now.
    await vi.waitFor(async () => expect((await claude()).binary?.version).toBe('2.0.0'), { timeout: 10_000 })
    const after = await claude()
    // The newer one is kept now: it is Update's, not another roll back.
    expect(after.rollback).toBeUndefined()
    harness.stop()
  })

  it('a roll back that cannot run fails with the reason and keeps the offer for Retry', async () => {
    const state = { kept: '2.0.0', fails: 'The earlier Codex files changed since install (bin/codex), so Mousse won\'t run them.' }
    const { harness, claude, ended, versionFile } = fixture({ own: false, runtime: keeping(state) })
    await claude()
    const started = await harness.instances.update('claude', '2.0.0')
    await vi.waitFor(() => expect(ended(started.operationId)).toBeDefined(), { timeout: 10_000 })
    const event = ended(started.operationId)
    expect(event?.type === 'operation' && event.data.phase === 'failed' && event.data.error.message).toBe(state.fails)
    expect(existsSync(versionFile)).toBe(false)
    expect((await claude()).rollback).toEqual({ version: '2.0.0', kept: true })
    harness.stop()
  })
})

describe('the record of versions', () => {
  it('is kept per executable, written only when a version changes, and read back after a restart', () => {
    const dir = home()
    const file = join(dir, 'harness', 'worked-versions.json')
    const worked = new WorkedVersions(dir, { platform: 'linux', realpath: (path) => path })
    worked.record('/usr/local/bin/claude', '2.1.0')
    worked.record('/opt/homebrew/bin/claude', '2.0.5')
    expect(existsSync(file)).toBe(true)
    // The same version again writes nothing: the file deleted now stays gone.
    rmSync(file)
    worked.record('/usr/local/bin/claude', '2.1.0')
    expect(existsSync(file)).toBe(false)
    worked.record('/usr/local/bin/claude', '2.2.0')
    const again = new WorkedVersions(dir, { platform: 'linux', realpath: (path) => path })
    expect(again.get('/usr/local/bin/claude')).toBe('2.2.0')
    expect(again.get('/opt/homebrew/bin/claude')).toBe('2.0.5')
    expect(again.get('/usr/bin/claude')).toBeUndefined()
  })

  it('keeps the version an update replaced: the first check only notes one, the same version writes nothing', () => {
    const dir = home()
    const file = join(dir, 'harness', 'worked-versions.json')
    const versions = new WorkedVersions(dir, { platform: 'linux', realpath: (path) => path })
    expect(versions.seen('/usr/local/bin/codex', '0.160.0')).toBe(false)
    expect(versions.replaced('/usr/local/bin/codex')).toBeUndefined()
    rmSync(file)
    expect(versions.seen('/usr/local/bin/codex', '0.160.0')).toBe(false)
    expect(existsSync(file)).toBe(false)
    expect(versions.seen('/usr/local/bin/codex', '0.165.0')).toBe(true)
    expect(versions.seen('/usr/local/bin/codex', '0.166.0')).toBe(true)
    const again = new WorkedVersions(dir, { platform: 'linux', realpath: (path) => path })
    expect(again.replaced('/usr/local/bin/codex')).toBe('0.165.0')
    // Another executable is not that one.
    expect(again.replaced('/opt/homebrew/bin/codex')).toBeUndefined()
    // A version a command should not name is never kept.
    expect(again.seen('/usr/local/bin/codex', '1.0.0; rm -rf /')).toBe(false)
    expect(again.replaced('/usr/local/bin/codex')).toBe('0.165.0')
  })

  // Claude Code's native install on macOS and Linux: the link on PATH leads to the file of the version it runs.
  const SHIM = '/Users/me/.local/bin/claude'
  const realOf = (version: string) => `/Users/me/.local/share/claude/versions/${version}`
  const ROWS: Array<[string, string, string]> = [
    // Recorded under the link, checked under the link after an update moved it to the next version.
    ['link, then link', SHIM, SHIM],
    // Recorded under the file (an entry set to it), checked under the link that still leads there.
    ['file, then link', realOf('2.1.330'), SHIM],
    // Recorded under the link, checked under the file it leads to.
    ['link, then file', SHIM, realOf('2.1.330')]
  ]
  it.each(ROWS)('a native install recorded under its link or its file matches either (%s)', (_name, recordedAt, checkedAt) => {
    const dir = home()
    const links: Record<string, string> = { [SHIM]: realOf('2.1.330') }
    const worked = new WorkedVersions(dir, { platform: 'darwin', realpath: (path) => links[path] ?? path })
    worked.record(recordedAt, '2.1.330')
    // After the update, the link leads to the new version's file, as `claude update` leaves it.
    if (checkedAt === SHIM && recordedAt === SHIM) links[SHIM] = realOf('2.1.332')
    expect(new WorkedVersions(dir, { platform: 'darwin', realpath: (path) => links[path] ?? path }).get(checkedAt)).toBe('2.1.330')
    // Another program is not that one.
    expect(worked.get('/usr/local/bin/claude')).toBeUndefined()
  })

  it('compares Windows paths without case, and never keeps a version a command should not name', () => {
    const dir = home()
    const worked = new WorkedVersions(dir, { platform: 'win32', realpath: (path) => path })
    worked.record('C:\\Users\\Me\\.local\\bin\\claude.exe', '2.1.0')
    expect(worked.get('c:\\users\\me\\.local\\bin\\CLAUDE.EXE')).toBe('2.1.0')
    worked.record('C:\\x\\codex.exe', '1.0.0; rm -rf /')
    expect(worked.get('C:\\x\\codex.exe')).toBeUndefined()
  })
})

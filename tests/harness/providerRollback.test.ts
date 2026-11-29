/**
 * "Go back to <version>": the last version a turn finished on with an executable is kept per executable, offered
 * while the installed one differs, and installed through the owner's command the way an update runs, succeeding only
 * when the CLI then reads that version. The owner's "CLI" here is Node running a script; no real CLI is installed.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProviderAdapter, TurnResult } from '../../src/mms/harness/adapter'
import type { HarnessDriver } from '../../src/mms/harness/driver'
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
 * A Claude entry on `process.execPath` whose version is the one in `version.txt` (else 2.1.0), turns that end
 * normally or fail as `turn` says, and an owner command that runs `script` with the version to go back to.
 */
function fixture(script: string, options: { noCommand?: boolean } = {}) {
  const dir = home()
  const versionFile = join(dir, 'version.txt')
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
  const base = adapterDriver(adapter, { runtime: { managed: () => ({ path: process.execPath, version: version() }), auth: async () => ({ state: 'signed_in' }) } })
  writeFileSync(join(dir, 'script.js'), script.replaceAll('VERSION_FILE', JSON.stringify(versionFile)))
  const driver: HarnessDriver = { ...base, installVersionCommand: (_owner, target) => (options.noCommand ? undefined : `node ${join(dir, 'script.js')} ${target}`) }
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
  return { dir, harness, turn, runTurn, claude, versionFile, ended, workedFile: join(dir, 'harness', 'worked-versions.json') }
}

/** Installs the version it is given, as `claude install <version>` does. */
const INSTALLS = "require('node:fs').writeFileSync(VERSION_FILE, process.argv[2])"

describe('going back to the version that worked', () => {
  it('a turn that ends normally records its version; a failed turn does not; the offer shows only while they differ', async () => {
    const { harness, turn, runTurn, claude, versionFile, workedFile } = fixture(INSTALLS)
    expect((await claude()).binary?.version).toBe('2.1.0')
    await runTurn()
    // Kept under the executable's path (and the file it leads to, when that is another path).
    expect(JSON.parse(readFileSync(workedFile, 'utf8')).executables).toMatchObject({ [process.platform === 'win32' ? process.execPath.toLowerCase() : process.execPath]: '2.1.0' })
    // The installed version is the one that worked: nothing to go back to.
    expect((await claude()).rollback).toBeUndefined()

    // The CLI updated itself to a version whose turns fail.
    writeFileSync(versionFile, '2.2.0')
    await harness.instances.recheck('claude')
    turn.fails = true
    await expect(runTurn()).rejects.toThrow(/API Error/)
    expect((await claude()).rollback).toEqual({ version: '2.1.0', command: expect.stringMatching(/ 2\.1\.0$/) })
    expect(new Set(Object.values(JSON.parse(readFileSync(workedFile, 'utf8')).executables))).toEqual(new Set(['2.1.0']))

    // A turn that ends normally on the new version: it works, so the offer goes.
    turn.fails = false
    await runTurn()
    expect((await claude()).rollback).toBeUndefined()
    harness.stop()
  })

  it('Go back runs the owner command for that version, as an update runs, and succeeds when the CLI reads it', async () => {
    const { harness, runTurn, claude, versionFile, ended } = fixture(INSTALLS)
    await claude()
    await runTurn()
    writeFileSync(versionFile, '2.2.0')
    await harness.instances.recheck('claude')
    const spawned: string[][] = []
    const stops = observeHarnessSpawns((entry) => {
      if (entry.purpose === 'update') spawned.push(entry.args)
    })

    // Only the version on offer.
    await expect(harness.instances.update('claude', '2.0.0')).rejects.toMatchObject({ code: 'unsupported' })
    const started = await harness.instances.update('claude', '2.1.0')
    expect(started).toMatchObject({ instanceId: 'claude', kind: 'rollback' })
    await vi.waitFor(() => expect(ended(started.operationId)).toBeDefined(), { timeout: 10_000 })
    expect(ended(started.operationId)).toMatchObject({ data: { phase: 'completed' } })
    expect(spawned).toEqual([[expect.stringMatching(/script\.js$/), '2.1.0']])
    const after = await claude()
    expect(after.binary?.version).toBe('2.1.0')
    expect(after.rollback).toBeUndefined()
    stops()
    harness.stop()
  })

  it('fails when the command succeeds but the CLI then reads another version', async () => {
    // Exits 0 without changing anything, as npm does after installing under another prefix.
    const { harness, runTurn, claude, versionFile, ended } = fixture('process.exit(0)')
    await claude()
    await runTurn()
    writeFileSync(versionFile, '2.2.0')
    await harness.instances.recheck('claude')
    const started = await harness.instances.update('claude', '2.1.0')
    await vi.waitFor(() => expect(ended(started.operationId)).toBeDefined(), { timeout: 10_000 })
    const event = ended(started.operationId)
    expect(event?.type === 'operation' && event.data.phase === 'failed' && event.data.error.message).toMatch(/^Still 2\.2\.0 after /)
    expect((await claude()).rollback?.version).toBe('2.1.0')
    harness.stop()
  })

  it('without a command for the owner, offers the version only and refuses to run anything', async () => {
    const { harness, runTurn, claude, versionFile } = fixture(INSTALLS, { noCommand: true })
    await claude()
    await runTurn()
    writeFileSync(versionFile, '2.2.0')
    await harness.instances.recheck('claude')
    expect((await claude()).rollback).toEqual({ version: '2.1.0' })
    await expect(harness.instances.update('claude', '2.1.0')).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('no command') })
    harness.stop()
  })
})

describe('the record of versions that worked', () => {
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

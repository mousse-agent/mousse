import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AntigravityProviderService } from '../../src/mms/harness/acp/presets/antigravity/AntigravityProviderService'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { RunStoreError } from '../../src/mms/run/db/RunStoreError'
import { PiStubAdapter } from '../support/piStub'
import type { ProviderAdapter } from '../../src/mms/harness/adapter'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import type { HarnessGatewayEvent } from '../../src/mms/harness/gateway'
import { decodeInstanceConfig, type DriverRuntime, type HarnessDriver } from '../../src/mms/harness/driver'
import { instanceStateDir } from '../../src/mms/harness/instances'
import { LatestVersionCache } from '../../src/mms/harness/latest'
import { observeHarnessSpawns } from '../../src/mms/harness/spawn'
import { describeStatus } from '../../src/shared/harness/status'
import { asInstanceConfigPatch } from '../../src/mms/protocol/validators'
import type { ProviderDriverKind } from '../../src/shared/providerInstances'

const pi = (): PiStubAdapter => new PiStubAdapter()

const fake = (driver: ProviderDriverKind, configured = true): ProviderAdapter => ({
  driver,
  capabilities: pi().capabilities,
  configured: () => configured,
  startTurn: async () => { throw new Error('unused') },
  interrupt: async () => 'not_active'
})

/**
 * An in-memory profile whose stored map is `stored` and was never seeded, so the first read adds the
 * vendor agents; `credentials` are the credentialed pi providers.
 */
const instances = (stored?: Record<string, unknown>, credentials: string[] = []) => {
  let value: unknown = stored
  let seedVersion: number | undefined
  return new ProviderInstanceService({
    store: { read: () => ({ instances: value, seedVersion }), write: (next) => { value = next.instances; seedVersion = next.seedVersion } },
    providerAuth: { credentials: { listProviderIds: () => credentials } }
  })
}

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn()
  } catch (error) {
    return (error as { code?: string }).code
  }
  return undefined
}

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-gateway-'))
  homes.push(dir)
  return dir
}

const full = (source = instances(), extra: { models?: Partial<Record<ProviderDriverKind, Array<{ id: string; label: string }>>> } = {}) => {
  const adapters = { pi: pi(), claude: fake('claude'), antigravity: fake('antigravity'), codex: fake('codex') }
  const drivers = Object.values(adapters).map((adapter) =>
    adapterDriver(adapter, { runtime: { models: () => extra.models?.[adapter.driver] ?? [] } }))
  const harness = testHarness({ drivers, instances: source, profileHome: home() })
  return { harness, adapters }
}

describe('provider shutdown', () => {
  it('waits for added runtimes, including one already being retired', async () => {
    let finishActive!: () => void
    let finishRetired!: () => void
    const active = new Promise<void>((resolve) => { finishActive = resolve })
    const retiring = new Promise<void>((resolve) => { finishRetired = resolve })
    const retire = vi.fn(() => retiring)
    const both = vi.fn()
    const config = instances({
      'claude:work': { driver: 'claude', enabled: true },
      'claude:other': { driver: 'claude', enabled: true }
    })
    const driver = adapterDriver(fake('claude'))
    const harness = testHarness({
      profileHome: home(),
      instances: config,
      drivers: [{ ...driver, multiInstance: true, create: (context) => ({
        ...driver.create(context),
        stop: () => {
          if (context.instanceId === 'claude:work') return active
          if (context.instanceId === 'claude:other') return retire()
        }
      }) }]
    })
    for (const instanceId of ['claude:work', 'claude:other'])
      harness.resolveStored({ instanceId, model: 'sonnet' }, { purpose: 'turn' })
    await harness.instances.remove('claude:other')
    expect(retire).toHaveBeenCalledTimes(1)
    const stopped = harness.stop().then(both)
    finishActive()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(both).not.toHaveBeenCalled()
    finishRetired()
    await stopped
    expect(both).toHaveBeenCalledTimes(1)
  })
})

it.each(['active', 'retired'])('reports a failing %s provider runtime stop during shutdown', async (state) => {
  const failure = new Error('Windows Job accounting failed')
  const stop = vi.fn<() => Promise<void>>().mockRejectedValueOnce(failure).mockResolvedValue(undefined)
  const peerStop = vi.fn(async () => {})
  const claude = adapterDriver(fake('claude'), { runtime: { stop } })
  const codex = adapterDriver(fake('codex'), { runtime: { stop: peerStop } })
  const harness = testHarness({ drivers: [claude, codex], instances: instances(), profileHome: home() })
  harness.resolveStored({ instanceId: 'claude', llmProvider: '', model: 'm' }, { purpose: 'turn' })
  harness.resolveStored({ instanceId: 'codex', llmProvider: '', model: 'm' }, { purpose: 'turn' })
  if (state === 'retired') {
    await harness.instances.configure('claude', { env: { CHANGED: '1' } })
    expect(stop).toHaveBeenCalled()
  }

  await expect(harness.stop()).rejects.toMatchObject({ errors: [failure] })
  const beforeRetry = stop.mock.calls.length
  expect(peerStop).toHaveBeenCalledOnce()
  await expect(harness.stop()).resolves.toBeUndefined()
  expect(stop).toHaveBeenCalledTimes(beforeRetry + 1)
  await expect(harness.stop()).resolves.toBeUndefined()
  expect(stop).toHaveBeenCalledTimes(beforeRetry + 1)
  expect(peerStop).toHaveBeenCalledOnce()
})

describe('harness gateway: resolution (absorbs AdapterRegistry)', () => {
  it('resolves each seeded instance to its driver', () => {
    const { harness } = full(instances(undefined, ['openai']))
    expect(harness.resolveStored({ instanceId: 'claude', llmProvider: '', model: 'm' }, { purpose: 'turn' })).toMatchObject({ instanceId: 'claude', llmProvider: 'claude-subscription', driver: 'claude' })
    expect(harness.resolveStored({ instanceId: 'antigravity', llmProvider: '', model: 'm' }, { purpose: 'turn' })).toMatchObject({ llmProvider: 'antigravity', driver: 'antigravity' })
    expect(harness.resolveStored({ instanceId: 'codex', llmProvider: '', model: 'm' }, { purpose: 'turn' })).toMatchObject({ llmProvider: 'codex', driver: 'codex' })
    expect(harness.resolveStored({ instanceId: 'pi:openai', llmProvider: '', model: 'm' }, { purpose: 'turn' })).toMatchObject({ driver: 'pi', llmProvider: 'openai' })
    expect(harness.resolveStored({ instanceId: 'pi:anthropic', llmProvider: '', model: 'm' }, { purpose: 'turn' })).toMatchObject({ llmProvider: 'anthropic', driver: 'pi' })
  })

  it('routes older llmProvider selections through the legacy mapping', () => {
    const { harness } = full()
    expect(harness.resolveStored({ llmProvider: 'claude-subscription', model: 'm' }, { purpose: 'turn' }).instanceId).toBe('claude')
    expect(harness.resolveStored({ llmProvider: 'openai', model: 'm' }, { purpose: 'turn' }).instanceId).toBe('pi:openai')
    expect(harness.resolveStored({ instanceId: 'claude', llmProvider: 'openai', model: 'm' }, { purpose: 'turn' }).driver).toBe('claude')
  })

  it('rejects unknown and disabled instances by name; stopping still reaches a disabled one', () => {
    const { harness } = full(instances({ codex: { driver: 'codex', enabled: false } }))
    for (const id of ['whatever', 'claude-subscription', 'pi:not-a-provider', 'pi:'])
      expect(codeOf(() => harness.resolveStored({ instanceId: id, llmProvider: '', model: 'm' }, { purpose: 'turn' }))).toBe('provider_instance_unknown')
    expect(codeOf(() => harness.resolveStored({ instanceId: 'codex', llmProvider: '', model: 'm' }, { purpose: 'turn' }))).toBe('provider_instance_disabled')
    expect(harness.resolveStored({ instanceId: 'codex', llmProvider: '', model: 'm' }, { purpose: 'turn', allowDisabled: true }).driver).toBe('codex')
    // The public resolve() reports harness codes.
    expect(codeOf(() => harness.resolve({ instanceId: 'codex', model: 'm' }, { kind: 'device' }, 'composer'))).toBe('instance_disabled')
    expect(codeOf(() => harness.resolve({ instanceId: 'nope', model: 'm' }, { kind: 'device' }, 'composer'))).toBe('instance_unknown')
  })

  it('reports a driver without a runtime as a bad request', () => {
    const harness = testHarness({ adapters: [pi()], instances: instances(), profileHome: home() })
    let error: unknown
    try {
      harness.resolveStored({ instanceId: 'antigravity', llmProvider: '', model: 'm' }, { purpose: 'turn' })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(RunStoreError)
    expect((error as RunStoreError).code).toBe('bad_request')
  })

  it('has no bare pi route: a selection naming nothing, or the retired `pi` id, is no_model_selected', () => {
    const { harness } = full()
    for (const selection of [{ llmProvider: '' }, { instanceId: ' ', llmProvider: ' ' }, { instanceId: 'pi', llmProvider: '' }])
      for (const options of [{ purpose: 'turn' as const }, { purpose: 'turn' as const, allowDisabled: true }])
        expect(codeOf(() => harness.resolveStored({ ...selection, model: 'm' }, options))).toBe('no_model_selected')
  })

  it('offers only enabled, signed-in vendor instances as configured providers', () => {
    const { harness } = full(instances({ antigravity: { driver: 'antigravity', enabled: false } }))
    expect(harness.configuredProviderIds()).toEqual(['claude-subscription', 'codex'])
    const signedOut = testHarness({ adapters: [pi(), fake('claude', false)], instances: instances(), profileHome: home() })
    expect(signedOut.configuredProviderIds()).toEqual([])
  })

  it('refuses a second driver of the same kind', () => {
    expect(() => testHarness({ adapters: [pi(), pi()], profileHome: home() })).toThrow(/already registered/)
  })

  it('keeps today\'s capability values and adds contextUsage', () => {
    const { harness } = full()
    expect(harness.resolveStored({ instanceId: 'pi:openai', llmProvider: '', model: 'm' }, { purpose: 'turn' }).caps).toMatchObject({ ...pi().capabilities, contextUsage: 'none' })
  })
})

describe('harness gateway: scope and model prefs', () => {
  it('turns an instance on or off for the computer, and ignores the per-project switches an older Mousse stored', async () => {
    const profileHome = home()
    // Written by a Mousse that still had per-project switches: Claude off in p1, Codex on there.
    mkdirSync(join(profileHome, 'harness'), { recursive: true })
    const stored = { version: 1, projects: { p1: { instances: { claude: { enabled: false }, codex: { enabled: true } } } } }
    writeFileSync(join(profileHome, 'harness', 'scopes.json'), JSON.stringify(stored))
    const source = instances({ codex: { driver: 'codex', enabled: false } })
    const harness = testHarness({ adapters: [pi(), fake('claude'), fake('antigravity'), fake('codex')], instances: source, profileHome })
    const project = { kind: 'project' as const, projectId: 'p1' }

    const inProject = await harness.instances.snapshots(project)
    expect(inProject.find((entry) => entry.instanceId === 'claude')!.enabled).toEqual({ device: true, effective: true, setBy: 'device' })
    expect(inProject.find((entry) => entry.instanceId === 'codex')!.enabled).toEqual({ device: false, effective: false, setBy: 'device' })
    expect(harness.resolve({ instanceId: 'claude', model: 'm' }, project, 'composer').driver).toBe('claude')

    expect((await harness.instances.setEnabled('codex', true)).enabled).toEqual({ device: true, effective: true, setBy: 'device' })
    expect((await harness.instances.setEnabled('claude', false)).enabled).toEqual({ device: false, effective: false, setBy: 'device' })
    expect(codeOf(() => harness.resolve({ instanceId: 'claude', model: 'm' }, project, 'composer'))).toBe('instance_disabled')
    // The stored file is left as it was: nothing is deleted.
    expect(JSON.parse(readFileSync(join(profileHome, 'harness', 'scopes.json'), 'utf8'))).toEqual(stored)
  })

  it('lists models by name in one style, and keeps their names while the list is empty', async () => {
    const listed = { codex: [{ id: 'gpt-6.1-sol', label: 'gpt-6.1-sol' }, { id: 'gpt-6-luna', label: 'GPT-6 Luna' }], claude: [{ id: 'opus', label: 'Opus 5.5' }] }
    const { harness } = full(instances(), { models: listed })
    const codexOf = async () => (await harness.instances.snapshots({ kind: 'device' })).find((entry) => entry.instanceId === 'codex')!
    const claude = (await harness.instances.snapshots({ kind: 'device' })).find((entry) => entry.instanceId === 'claude')!
    expect(claude.models.entries.map((entry) => entry.label)).toEqual(['Claude Opus 5.5'])
    const first = await codexOf()
    expect(first.models.entries.map((entry) => entry.label)).toEqual(['GPT-6.1 Sol', 'GPT-6 Luna'])
    expect(first.models.names).toBeUndefined()
    // Codex before its first listing, or after an account change: nothing listed, names kept.
    listed.codex.splice(0)
    const empty = await codexOf()
    expect(empty.models.entries).toEqual([])
    expect(empty.models.names).toEqual({ 'gpt-6.1-sol': 'GPT-6.1 Sol', 'gpt-6-luna': 'GPT-6 Luna' })
  })

  it('hidden models are rejected for every purpose and leave the pickers', async () => {
    const store: Record<string, unknown> = {}
    const { harness } = full(instances(undefined, []), { models: { claude: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }] } })
    void store
    await harness.instances.setModelPrefs('claude', { hidden: ['opus'], order: ['sonnet'], favorites: ['sonnet'], custom: [{ id: 'opus-x', capabilities: { efforts: ['high'], images: true } }] })
    // Every effort representation of the hidden base: a suffix on the id, or the effort field.
    const representations = [
      { model: 'opus' },
      ...['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((effort) => ({ model: `opus:${effort}` })),
      { model: 'opus', effort: 'high' }
    ]
    for (const purpose of ['composer', 'default', 'delegate_task', 'definition', 'workflow', 'cli_model', 'turn'] as const)
      for (const selection of representations)
        expect(codeOf(() => harness.resolve({ instanceId: 'claude', ...selection }, { kind: 'device' }, purpose)), `${purpose} ${JSON.stringify(selection)}`).toBe('model_hidden')
    for (const selection of representations)
      expect(codeOf(() => harness.resolveStored({ instanceId: 'claude', llmProvider: '', model: selection.model }, { purpose: 'turn' }))).toBe('model_hidden')
    // The refusal names the model as the instance lists it, not its id.
    expect(() => harness.resolve({ instanceId: 'claude', model: 'opus:low' }, { kind: 'device' }, 'turn')).toThrow(/^Claude Opus is hidden\. /)
    // Another model at an effort still resolves; a colon that is not an effort is part of the id.
    expect(harness.resolve({ instanceId: 'claude', model: 'sonnet:high' }, { kind: 'device' }, 'turn').driver).toBe('claude')
    expect(harness.resolve({ instanceId: 'claude', model: 'opus:thinking' }, { kind: 'device' }, 'turn').driver).toBe('claude')
    // Stopping or reading running work still resolves it.
    expect(harness.resolveStored({ instanceId: 'claude', llmProvider: '', model: 'opus' }, { purpose: 'turn', allowDisabled: true }).driver).toBe('claude')

    const models = harness.catalog.models('claude', { kind: 'device' })
    expect(models.map((model) => [model.id, model.hidden, model.favorite, model.source])).toEqual([
      ['sonnet', false, true, 'catalog'],
      ['opus', true, false, 'catalog'],
      ['opus-x', false, false, 'custom']
    ])
  })

  it('overlapping prefs saves keep each other: a reorder and stars edit the stored lists', async () => {
    const { harness } = full(instances(undefined, []), { models: { claude: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }, { id: 'haiku', label: 'Haiku' }] } })
    await harness.instances.setModelPrefs('claude', { star: ['opus'] })
    // Sent together from one view of the page: a reorder, then two stars and a hide.
    await Promise.all([
      harness.instances.setModelPrefs('claude', { order: ['haiku', 'sonnet', 'opus'] }),
      harness.instances.setModelPrefs('claude', { star: ['sonnet'] }),
      harness.instances.setModelPrefs('claude', { star: ['haiku'], unstar: ['opus'] }),
      harness.instances.setModelPrefs('claude', { hide: ['opus'] })
    ])
    const models = harness.catalog.models('claude', { kind: 'device' })
    expect(models.map((model) => [model.id, model.favorite, model.hidden])).toEqual([
      ['haiku', true, false],
      ['sonnet', true, false],
      ['opus', false, true]
    ])
    await harness.instances.setModelPrefs('claude', { unhide: ['opus'], unstar: ['haiku', 'sonnet'] })
    expect(harness.catalog.models('claude', { kind: 'device' }).filter((model) => model.favorite || model.hidden)).toEqual([])
  })
})

describe('harness gateway: instances', () => {
  it('adds a second instance with its own id, config and state directory, and removes it', async () => {
    const profileHome = home()
    let stored: unknown
    let seedVersion: number | undefined
    const source = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion }), write: (next) => { stored = next.instances; seedVersion = next.seedVersion } } })
    const claude = adapterDriver(fake('claude'))
    const multi = { ...claude, multiInstance: true, privateHome: true, decodeConfig: (raw: Record<string, unknown> | undefined) => decodeInstanceConfig(raw, { privateHome: true }) }
    const harness = testHarness({ drivers: [adapterDriver(pi()), multi], instances: source, profileHome })
    const events: HarnessGatewayEvent[] = []
    harness.instances.subscribe((event) => events.push(event))

    const added = await harness.instances.add({ driver: 'claude', config: { displayName: 'Work' } })
    expect(added).toMatchObject({ instanceId: 'claude:work', driver: 'claude', displayName: 'Work', builtIn: false, config: { home: 'private', args: [], env: {} } })
    expect((stored as Record<string, unknown>)['claude:work']).toEqual({ driver: 'claude', enabled: true, config: { home: 'private', displayName: 'Work' } })
    expect(events.some((event) => event.type === 'snapshots')).toBe(true)
    // A second one with the same name gets its own id.
    expect((await harness.instances.add({ driver: 'claude', config: { displayName: 'Work' } })).instanceId).toBe('claude:work-2')

    const configured = await harness.instances.configure('claude:work', { args: ['--verbose'], env: { A: '1' } })
    expect(configured.config).toMatchObject({ args: ['--verbose'], env: { A: '1' } })
    await expect(harness.bind(harness.resolveStored({ instanceId: 'claude:work', llmProvider: '', model: 'm' }, { purpose: 'turn' }), { mode: 'agent' }))
      .resolves.toMatchObject({ instanceId: 'claude:work', driver: 'claude', homeId: 'private:claude:work', configRevision: 1, accountGeneration: 0 })

    // The sign-in in the private home stays; Mousse's own state of the instance goes.
    const stateDir = instanceStateDir(profileHome, 'claude:work')
    mkdirSync(join(stateDir, 'home'), { recursive: true })
    writeFileSync(join(stateDir, 'home', '.claude.json'), '{"oauthAccount":{"accountUuid":"old"}}')
    writeFileSync(join(stateDir, 'settings.json'), '{}')
    await harness.instances.remove('claude:work')
    expect((stored as Record<string, unknown>)['claude:work']).toBeUndefined()
    expect(existsSync(join(stateDir, 'home', '.claude.json'))).toBe(true)
    expect(existsSync(join(stateDir, 'settings.json'))).toBe(false)
    expect(codeOf(() => harness.resolveStored({ instanceId: 'claude:work', llmProvider: '', model: 'm' }, { purpose: 'turn' }))).toBe('provider_instance_unknown')
    // Re-adding the same name never reuses the kept home: the new instance has its own id and home.
    expect((await harness.instances.add({ driver: 'claude', config: { displayName: 'Work' } })).instanceId).toBe('claude:work-3')
    expect(existsSync(join(instanceStateDir(profileHome, 'claude:work-3'), 'home', '.claude.json'))).toBe(false)
    // Files a removal could not delete are never reused: the new instance gets another id.
    mkdirSync(instanceStateDir(profileHome, 'claude:other'), { recursive: true })
    expect((await harness.instances.add({ driver: 'claude', config: { displayName: 'Other' } })).instanceId).toBe('claude:other-2')
  })

  it('removes the seeded claude for good; adding Claude Code again uses the claude id on the user\'s own setup', async () => {
    const profileHome = home()
    let stored: unknown
    let seedVersion: number | undefined
    const source = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion }), write: (next) => { stored = next.instances; seedVersion = next.seedVersion } } })
    const claude = adapterDriver(fake('claude'))
    const multi = { ...claude, multiInstance: true, privateHome: true, decodeConfig: (raw: Record<string, unknown> | undefined) => decodeInstanceConfig(raw, { privateHome: true }) }
    const harness = testHarness({ drivers: [adapterDriver(pi()), multi], instances: source, profileHome })
    expect((await harness.instances.snapshots({ kind: 'device' })).map((snapshot) => snapshot.instanceId)).toContain('claude')

    await harness.instances.remove('claude')
    expect(stored).not.toHaveProperty('claude')
    // Not seeded again on the next read.
    expect(source.list()).not.toHaveProperty('claude')
    expect((await harness.instances.snapshots({ kind: 'device' })).map((snapshot) => snapshot.instanceId)).not.toContain('claude')
    expect(codeOf(() => harness.resolveStored({ instanceId: 'claude', llmProvider: '', model: 'm' }, { purpose: 'turn' }))).toBe('provider_instance_unknown')

    // With no Claude Code left, adding one takes the usual id and the user's own setup (no private home).
    const added = await harness.instances.add({ driver: 'claude', config: { displayName: 'Claude Code' } })
    expect(added).toMatchObject({ instanceId: 'claude', driver: 'claude', builtIn: true, config: { home: 'default' } })
    expect((stored as Record<string, unknown>).claude).toEqual({ driver: 'claude', enabled: true, config: { displayName: 'Claude Code' } })
    // A further one is another account.
    expect(await harness.instances.add({ driver: 'claude', config: { displayName: 'Work' } })).toMatchObject({ instanceId: 'claude:work', config: { home: 'private' } })
  })

  it('removal waits for a turn still running on a runtime a reconfiguration replaced', async () => {
    const profileHome = home()
    let stored: unknown
    let seedVersion: number | undefined
    const source = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion }), write: (next) => { stored = next.instances; seedVersion = next.seedVersion } } })
    let release: () => void = () => {}
    let entered = false
    const gated: ProviderAdapter = {
      ...fake('claude'),
      startTurn: async (input) => {
        entered = true
        await new Promise<void>((resolve) => { release = resolve })
        return { text: 'ok', aborted: false, modelName: input.model, totalResponseTimeMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextSignature: 's', nativeMessages: [] }
      }
    }
    const claude = adapterDriver(gated)
    const multi = { ...claude, multiInstance: true, privateHome: true, decodeConfig: (raw: Record<string, unknown> | undefined) => decodeInstanceConfig(raw, { privateHome: true }) }
    const harness = testHarness({ drivers: [adapterDriver(pi()), multi], instances: source, profileHome })
    const { instanceId } = await harness.instances.add({ driver: 'claude', config: { displayName: 'Work' } })
    const binding = await harness.bind(harness.resolveStored({ instanceId, llmProvider: '', model: 'm' }, { purpose: 'turn' }), { mode: 'agent' })
    const noop = () => {}
    const turn = harness.startTurn({
      binding,
      input: { runId: 'r', attemptId: 'a', threadId: 't', cwd: null, instanceId, model: 'm', llmProvider: 'claude-subscription', modelPinned: true, mode: 'agent', prompt: 'hi', messages: [], signal: new AbortController().signal },
      sink: { text: noop, thinking: noop, tool: noop, nativeMessages: noop, compaction: noop, retry: noop, progress: noop, usage: noop, providerRef: noop, steerAccepted: noop, providerMetrics: noop, lineEdits: noop },
      control: { drainSteer: () => undefined, heartbeat: noop },
      host: { tools: {}, context: { recoverOverflow: () => null, prepareNativeContext: () => null, nativeHistoryAfterTurn: () => '' } }
    })
    await vi.waitFor(() => expect(entered).toBe(true))
    const stateDir = instanceStateDir(profileHome, instanceId)
    // A new revision: the running turn keeps the old runtime, which the next use of the instance retires.
    await harness.instances.configure(instanceId, { env: { A: '1' } })
    await harness.instances.remove(instanceId)
    expect(existsSync(stateDir)).toBe(true)
    release()
    await turn.result
    expect(existsSync(stateDir)).toBe(false)
  })

  it('deletes a removed instance’s files only after its runtime’s processes exited (an async stop)', async () => {
    const profileHome = home()
    let exited!: () => void
    const stopped = new Promise<void>((resolve) => { exited = resolve })
    const claude = adapterDriver(fake('claude'), { runtime: { stop: () => stopped } })
    const multi = { ...claude, multiInstance: true, privateHome: true, decodeConfig: (raw: Record<string, unknown> | undefined) => decodeInstanceConfig(raw, { privateHome: true }) }
    const harness = testHarness({ drivers: [adapterDriver(pi()), multi], instances: instances(), profileHome })
    const { instanceId } = await harness.instances.add({ driver: 'claude', config: { displayName: 'Warm' } })
    const stateDir = instanceStateDir(profileHome, instanceId)
    mkdirSync(stateDir, { recursive: true })
    harness.resolveStored({ instanceId, llmProvider: '', model: 'm' }, { purpose: 'turn' })
    await harness.instances.remove(instanceId)
    expect(existsSync(stateDir)).toBe(true)
    exited()
    await vi.waitFor(() => expect(existsSync(stateDir)).toBe(false))
  })

  it('rejects a second instance of a single-instance driver', async () => {
    const { harness } = full()
    await expect(harness.instances.add({ driver: 'codex' })).rejects.toMatchObject({ code: 'unsupported' })
  })

  it('keeps unknown stored records and fields untouched', async () => {
    let stored: unknown = { future: { driver: 'acp', enabled: true, config: { x: 1 } }, claude: { driver: 'claude', enabled: true, extra: 'kept' } }
    const source = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
    const harness = testHarness({ adapters: [pi(), fake('claude')], instances: source, profileHome: home() })
    await harness.instances.setEnabled('claude', false)
    expect(stored).toMatchObject({ future: { driver: 'acp', enabled: true, config: { x: 1 } }, claude: { driver: 'claude', enabled: false, extra: 'kept' } })
  })

  it('runs sign-in as an operation: prompts as events, answered with respondSignIn', async () => {
    const claude = fake('claude')
    let answer: string | undefined
    const driver = adapterDriver(claude, {
      runtime: {
        signIn: async (session) => {
          answer = await session.createAuthCallbacks().prompt({ type: 'select', message: 'Run `claude auth login`, then check again.', options: [{ id: 'check', label: 'Check sign-in' }] })
          return { success: true }
        }
      }
    })
    const harness = testHarness({ drivers: [adapterDriver(pi()), driver], instances: instances(), profileHome: home() })
    const events: HarnessGatewayEvent[] = []
    harness.instances.subscribe((event) => events.push(event))
    const started = await harness.instances.signIn('claude')
    expect(started).toMatchObject({ instanceId: 'claude', kind: 'sign_in' })
    await expect(harness.instances.signIn('claude')).rejects.toMatchObject({ code: 'operation_busy' })
    await waitFor(() => events.some((event) => event.type === 'operation' && event.data.phase === 'prompt'))
    const prompt = events.find((event) => event.type === 'operation' && event.data.phase === 'prompt')
    const promptId = prompt?.type === 'operation' && prompt.data.phase === 'prompt' ? prompt.data.prompt.promptId : ''
    expect(await harness.instances.respondSignIn(started.operationId, { promptId: 'wrong', kind: 'select', value: 'check' })).toBe(false)
    expect(await harness.instances.respondSignIn(started.operationId, { promptId, kind: 'select', value: 'check' })).toBe(true)
    await waitFor(() => events.some((event) => event.type === 'operation' && event.data.phase === 'completed'))
    expect(answer).toBe('check')
    expect(await harness.instances.respondSignIn(started.operationId, { kind: 'cancel' })).toBe(false)
  })

  it('accepts a pasted redirect URL from the browser-link prompt when the code prompt came first (and after a link retry)', async () => {
    let pasted: string | undefined
    const driver = adapterDriver(fake('antigravity'), {
      runtime: {
        // A code-first flow: the pasted-URL fallback waits before the link is printed, and the link
        // is printed again on a retry.
        signIn: async (session) => {
          const callback = session.waitForCallbackUrl()
          const notify = session.createAuthCallbacks().notify
          notify({ type: 'auth_url', url: 'https://accounts.example/auth?try=1' })
          notify({ type: 'auth_url', url: 'https://accounts.example/auth?try=2' })
          pasted = await callback
          return { success: pasted.includes('code=abc') }
        }
      }
    })
    const harness = testHarness({ drivers: [adapterDriver(pi()), driver], instances: instances(), profileHome: home() })
    const events: HarnessGatewayEvent[] = []
    harness.instances.subscribe((event) => events.push(event))
    const started = await harness.instances.signIn('antigravity')
    const prompts = () => events.flatMap((event) => (event.type === 'operation' && event.data.phase === 'prompt' ? [event.data.prompt] : []))
    await waitFor(() => prompts().filter((prompt) => prompt.type === 'auth_url').length === 2)
    const [input, , retry] = prompts()
    expect(input.type).toBe('input')
    expect(retry).toMatchObject({ type: 'auth_url', url: 'https://accounts.example/auth?try=2', acceptsRedirectPaste: true })
    // A prompt of another operation's numbering is refused, and says so.
    expect(await harness.instances.respondSignIn(started.operationId, { promptId: 'other', kind: 'redirect_url', value: 'x' })).toBe(false)
    // The dialog answers the link it shows.
    expect(await harness.instances.respondSignIn(started.operationId, { promptId: retry.promptId, kind: 'redirect_url', value: 'http://localhost:1/cb?code=abc' })).toBe(true)
    await waitFor(() => events.some((event) => event.type === 'operation' && event.data.phase === 'completed'))
    expect(pasted).toBe('http://localhost:1/cb?code=abc')
    // Nothing waits any more.
    expect(await harness.instances.respondSignIn(started.operationId, { promptId: retry.promptId, kind: 'redirect_url', value: 'again' })).toBe(false)
  })

  describe('Antigravity sign-in whose Google link arrives late', () => {
    const services: AntigravityProviderService[] = []
    afterEach(() => { for (const service of services.splice(0)) service.stop() })

    /**
     * The real Antigravity service behind the real gateway, with only the agent process scripted:
     * it prints Google's link when `printLink` is called and finishes `authenticate` once its
     * loopback callback is hit, as Google's agent does.
     */
    async function lateLink() {
      const callbacks: string[] = []
      let signedIn: (() => void) | undefined
      const server = createServer((request, response) => {
        callbacks.push(request.url ?? '')
        response.end('ok')
        signedIn?.()
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const port = (server.address() as AddressInfo).port
      const link = `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=owned-state&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/`)}`
      let onAuthUrl: ((url: string) => void) | undefined
      const dir = home()
      const service = new AntigravityProviderService(dir, dir, new UserQuestionService(), undefined, {
        connect: (request) => {
          onAuthUrl = request.onAuthUrl
          const abort = new AbortController()
          return {
            child: { exitCode: 0, signalCode: null, kill: vi.fn() },
            connection: {
              signal: abort.signal,
              close: () => abort.abort(new Error('ACP closed')),
              agent: {
                request: async (method: string) => {
                  // A closed connection refuses every request.
                  abort.signal.throwIfAborted()
                  if (method === methods.agent.initialize) return { protocolVersion: PROTOCOL_VERSION }
                  if (method === methods.agent.authenticate) {
                    await new Promise<void>((resolve, reject) => {
                      signedIn = resolve
                      abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true })
                    })
                    return {}
                  }
                  if (method === methods.agent.session.new) return { sessionId: 's', configOptions: [{ id: 'model', type: 'select', options: [{ value: 'm', name: 'M' }] }] }
                  return {}
                },
                notify: async () => {}
              }
            }
          } as never
        }
      })
      services.push(service)
      // The 1.1.1 server from a manual path: it always signs in through Google.
      vi.spyOn(service as unknown as { runtime: () => unknown }, 'runtime').mockReturnValue({ kind: 'legacy', binary: join(dir, 'agy_acp_server'), source: 'manual' })
      const driver = adapterDriver(fake('antigravity'), { runtime: { signIn: (session, cwd) => service.login(session, cwd) } })
      const harness = testHarness({ drivers: [adapterDriver(pi()), driver], instances: instances(), profileHome: home() })
      const events: HarnessGatewayEvent[] = []
      harness.instances.subscribe((event) => events.push(event))
      const operation = () => events.flatMap((event) => (event.type === 'operation' ? [event.data] : []))
      const prompts = () => operation().flatMap((data) => (data.phase === 'prompt' ? [data.prompt] : []))
      /** The newest prompt that takes a pasted redirect. */
      const paste = () => prompts().filter((prompt) => prompt.type === 'auth_url' && prompt.acceptsRedirectPaste === true).at(-1)
      return {
        harness, operation, prompts, paste, callbacks, link, port,
        printLink: () => onAuthUrl!(link),
        close: () => new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }

    it('shows starting until the link, then offers the paste under that link and forwards only its own callback', async () => {
      const flow = await lateLink()
      try {
        const started = await flow.harness.instances.signIn('antigravity')
        await waitFor(() => flow.operation().some((data) => data.phase === 'progress'))
        // Waiting on Google: starting, with no field to paste into yet.
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(flow.operation().find((data) => data.phase === 'progress')).toMatchObject({ message: 'Starting Google sign-in…' })
        expect(flow.prompts()).toEqual([])
        expect(await flow.harness.instances.respondSignIn(started.operationId, { kind: 'redirect_url', value: `http://127.0.0.1:${flow.port}/?state=owned-state&code=early` })).toBe(false)

        flow.printLink()
        // Printed again (stdout and the browser helper): still the one link.
        flow.printLink()
        await waitFor(() => flow.paste() !== undefined)
        expect(flow.prompts().every((prompt) => prompt.type === 'auth_url' && prompt.url === flow.link)).toBe(true)

        // A redirect of another sign-in fails the loopback check; the link is shown again with the reason, still taking a paste.
        const first = flow.paste()!
        expect(await flow.harness.instances.respondSignIn(started.operationId, { promptId: first.promptId, kind: 'redirect_url', value: `http://127.0.0.1:${flow.port}/?state=other-state&code=stale` })).toBe(true)
        await waitFor(() => flow.paste()!.promptId !== first.promptId)
        expect(flow.paste()).toMatchObject({ url: flow.link, instructions: 'Redirect URL does not match this Google sign-in flow' })
        expect(flow.callbacks).toEqual([])

        expect(await flow.harness.instances.respondSignIn(started.operationId, { promptId: flow.paste()!.promptId, kind: 'redirect_url', value: `http://127.0.0.1:${flow.port}/?state=owned-state&code=one-time-code` })).toBe(true)
        // Reported as signed in, not cancelled.
        await waitFor(() => flow.operation().some((data) => data.phase === 'completed'))
        expect(flow.operation().some((data) => data.phase === 'cancelled')).toBe(false)
        expect(flow.callbacks).toEqual(['/?state=owned-state&code=one-time-code'])
        expect(flow.prompts().some((prompt) => prompt.type !== 'auth_url')).toBe(false)
      } finally { await flow.close() }
    })

    it('cancelled while starting, it ends without ever asking for a paste', async () => {
      const flow = await lateLink()
      try {
        const started = await flow.harness.instances.signIn('antigravity')
        await waitFor(() => flow.operation().some((data) => data.phase === 'progress'))
        expect(await flow.harness.instances.respondSignIn(started.operationId, { kind: 'cancel' })).toBe(true)
        await waitFor(() => flow.operation().some((data) => data.phase === 'cancelled'))
        // A link printed by the closing agent is not shown.
        flow.printLink()
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(flow.prompts()).toEqual([])
      } finally { await flow.close() }
    })
  })

  it('runs install as an operation: an id at once, progress as events, cancel ends it', async () => {
    const antigravity = fake('antigravity')
    let release: (() => void) | undefined
    let cancelled = false
    const driver = adapterDriver(antigravity, {
      runtime: {
        install: (onProgress) => new Promise<void>((resolve, reject) => {
          onProgress({ message: 'Downloading' })
          onProgress({ message: 'Downloading 57 MB of 136 MB', receivedBytes: 57_000_000, totalBytes: 136_000_000 })
          release = () => (cancelled ? reject(new Error('Install cancelled')) : resolve())
        }),
        cancelInstall: () => {
          cancelled = true
          release?.()
          return true
        }
      }
    })
    const harness = testHarness({ drivers: [adapterDriver(pi()), adapterDriver(fake('claude')), driver], instances: instances(), profileHome: home() })
    const events: HarnessGatewayEvent[] = []
    harness.instances.subscribe((event) => events.push(event))
    expect(await harness.instances.cancelInstall('no-such-operation')).toBe(false)
    const started = await harness.instances.install('antigravity')
    expect(started).toMatchObject({ instanceId: 'antigravity', kind: 'install' })
    await expect(harness.instances.install('antigravity')).rejects.toMatchObject({ code: 'operation_busy' })
    await waitFor(() => events.some((event) => event.type === 'operation' && event.data.phase === 'progress' && event.data.fraction !== undefined))
    // Byte progress reaches the downloads indicator with its bytes and their fraction; a plain step has neither.
    const progress = events.flatMap((event) => (event.type === 'operation' && event.data.phase === 'progress' ? [event.data] : []))
    expect(progress.map((data) => [data.message, data.fraction, data.receivedBytes, data.totalBytes]))
      .toEqual([['Downloading', undefined, undefined, undefined], ['Downloading 57 MB of 136 MB', 57 / 136, 57_000_000, 136_000_000]])
    expect(await harness.instances.cancelInstall(started.operationId)).toBe(true)
    await waitFor(() => events.some((event) => event.type === 'operation' && event.data.phase === 'cancelled'))
    expect(await harness.instances.cancelInstall(started.operationId)).toBe(false)
    await expect(harness.instances.install('claude')).rejects.toMatchObject({ code: 'unsupported' })
  })
})

describe('harness gateway: update available', () => {
  const device = { kind: 'device' } as const
  const response = (version: string) => new Response(JSON.stringify({ version }), { status: 200 })

  it('shows a newer published version without checking the CLI again, and never fetches during the check', async () => {
    let authChecks = 0
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const fetchImpl = vi.fn(async () => {
      await gate
      return response('2.2.0')
    }) as unknown as typeof fetch
    const dir = home()
    const base = adapterDriver(fake('claude'), {
      runtime: {
        managed: () => ({ path: process.execPath, version: '2.1.0' }),
        auth: async () => {
          authChecks += 1
          return { state: 'signed_in' }
        }
      }
    })
    const driver: HarnessDriver = {
      ...base,
      latestVersion: { kind: 'npm', package: '@anthropic-ai/claude-code' },
      updateCommand: (owner) => (owner === 'managed' ? 'fakecli update' : undefined)
    }
    const harness = testHarness({ drivers: [adapterDriver(pi()), driver, adapterDriver(fake('codex')), adapterDriver(fake('antigravity'))], instances: instances(), profileHome: dir, latest: new LatestVersionCache(dir, { fetchImpl }) })
    const events: HarnessGatewayEvent[] = []
    harness.instances.subscribe((event) => events.push(event))
    const spawned: string[] = []
    const stops = observeHarnessSpawns((entry) => spawned.push(entry.command))

    const before = (await harness.instances.snapshots(device)).find((snapshot) => snapshot.instanceId === 'claude')
    expect(before?.update).toBeUndefined()
    expect(authChecks).toBe(1)
    release?.()
    await waitFor(() => events.some((event) => event.type === 'snapshots' && event.data.snapshots.some((snapshot) => snapshot.instanceId === 'claude' && snapshot.update)))

    const after = (await harness.instances.snapshots(device)).find((snapshot) => snapshot.instanceId === 'claude')
    expect(after?.update).toEqual({ kind: 'advisory', command: 'fakecli update', latestVersion: '2.2.0' })
    expect(describeStatus(after!).detail).toBe('Update available: 2.2.0.')
    // The lookup ran once; the newer version needed no second check of the CLI.
    expect(authChecks).toBe(1)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(spawned).toEqual([])
    stops()
    harness.stop()
  })

  it('an install whose owner is not proven shows the newer version, and Update says why it cannot act', async () => {
    const fetchImpl = vi.fn(async () => response('2.2.0')) as unknown as typeof fetch
    const dir = home()
    const latest = new LatestVersionCache(dir, { fetchImpl })
    await latest.refresh({ kind: 'npm', package: '@anthropic-ai/claude-code' })
    const base = adapterDriver(fake('claude'), { runtime: { managed: () => ({ path: process.execPath, version: '2.1.0' }), auth: async () => ({ state: 'signed_in' }) } })
    // No update command for the managed owner and no install: nothing to run or click.
    const driver: HarnessDriver = { ...base, latestVersion: { kind: 'npm', package: '@anthropic-ai/claude-code' } }
    const harness = testHarness({ drivers: [adapterDriver(pi()), driver, adapterDriver(fake('codex')), adapterDriver(fake('antigravity'))], instances: instances(), profileHome: dir, latest })
    const snapshot = (await harness.instances.snapshots(device)).find((entry) => entry.instanceId === 'claude')
    expect(snapshot?.update).toEqual({ kind: 'notice', latestVersion: '2.2.0' })
    const status = describeStatus(snapshot!)
    expect(status.detail).toBe('Update available: 2.2.0.')
    expect(status.nextStep).toBeNull()
    await expect(harness.instances.update('claude')).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('2.2.0') })
    harness.stop()
  })

  it('two instances of one driver share one lookup and one publish', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const fetchImpl = vi.fn(async () => {
      await gate
      return response('2.2.0')
    }) as unknown as typeof fetch
    const dir = home()
    const base = adapterDriver(fake('claude'), { runtime: { managed: () => ({ path: process.execPath, version: '2.1.0' }), auth: async () => ({ state: 'signed_in' }) } })
    const driver: HarnessDriver = { ...base, multiInstance: true, privateHome: true, latestVersion: { kind: 'npm', package: '@anthropic-ai/claude-code' } }
    const harness = testHarness({ drivers: [adapterDriver(pi()), driver, adapterDriver(fake('codex')), adapterDriver(fake('antigravity'))], instances: instances(), profileHome: dir, latest: new LatestVersionCache(dir, { fetchImpl }) })
    await harness.instances.add({ driver: 'claude', config: { displayName: 'Work', home: 'private' } })
    await harness.instances.snapshots(device)
    await new Promise((resolve) => setTimeout(resolve, 50))
    const events: HarnessGatewayEvent[] = []
    harness.instances.subscribe((event) => events.push(event))
    release?.()
    await waitFor(() => events.length > 0)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(events.filter((event) => event.type === 'snapshots')).toHaveLength(1)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    harness.stop()
  })

  it('a managed install older than the published version updates in one click, and that starts the install', async () => {
    let installs = 0
    const base = adapterDriver(fake('antigravity'), {
      runtime: {
        managed: () => ({ path: process.execPath, version: '1.0.0' }),
        auth: async () => ({ state: 'signed_in' }),
        install: async () => {
          installs += 1
        }
      }
    })
    const driver: HarnessDriver = { ...base, canInstall: true, latestVersion: { kind: 'pinned', version: '1.1.0' } }
    const harness = testHarness({ drivers: [adapterDriver(pi()), adapterDriver(fake('claude')), adapterDriver(fake('codex')), driver], instances: instances(), profileHome: home() })
    const snapshot = (await harness.instances.snapshots(device)).find((entry) => entry.instanceId === 'antigravity')
    expect(snapshot?.update).toEqual({ kind: 'one_click', owner: 'managed', latestVersion: '1.1.0' })
    expect(await harness.instances.update('antigravity')).toMatchObject({ instanceId: 'antigravity', kind: 'update' })
    await waitFor(() => installs === 1)
    harness.stop()
  })

  it('an install its owner made updates with the owner command, reports a failure, and is checked again', async () => {
    const fetchImpl = vi.fn(async () => response('2.2.0')) as unknown as typeof fetch
    const dir = home()
    const latest = new LatestVersionCache(dir, { fetchImpl })
    await latest.refresh({ kind: 'npm', package: '@anthropic-ai/claude-code' })
    // The owner's "CLI" is Node running a script: it records its arguments, or fails like a real updater.
    const marker = join(dir, 'updated.txt')
    const script = join(dir, 'update.js')
    writeFileSync(script, `if (process.argv[2] === '--fail') { console.error('EACCES: permission denied'); process.exit(3) } require('node:fs').writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' '))`)
    let command = `node ${script} --fail`
    let checks = 0
    // The update writes the marker: the CLI is then the newer version.
    const base = adapterDriver(fake('claude'), {
      runtime: {
        managed: () => ({ path: process.execPath, version: existsSync(marker) ? '2.2.0' : '2.1.0' }),
        auth: async () => {
          checks += 1
          return { state: 'signed_in' }
        }
      }
    })
    const driver: HarnessDriver = { ...base, latestVersion: { kind: 'npm', package: '@anthropic-ai/claude-code' }, updateCommand: () => command }
    const harness = testHarness({ drivers: [adapterDriver(pi()), driver, adapterDriver(fake('codex')), adapterDriver(fake('antigravity'))], instances: instances(), profileHome: dir, latest })
    const events: HarnessGatewayEvent[] = []
    harness.instances.subscribe((event) => events.push(event))
    const spawned: string[][] = []
    const stops = observeHarnessSpawns((entry) => {
      if (entry.purpose === 'update') spawned.push([entry.command, ...entry.args])
    })
    const phase = (operationId: string, wanted: string) =>
      events.some((event) => event.type === 'operation' && event.data.operationId === operationId && event.data.phase === wanted)

    const snapshot = (await harness.instances.snapshots(device)).find((entry) => entry.instanceId === 'claude')
    expect(snapshot?.update).toEqual({ kind: 'advisory', command, latestVersion: '2.2.0' })

    const failing = await harness.instances.update('claude')
    await waitFor(() => phase(failing.operationId, 'failed'), 10_000)
    const failed = events.find((event) => event.type === 'operation' && event.data.operationId === failing.operationId && event.data.phase === 'failed')
    expect(failed?.type === 'operation' && failed.data.phase === 'failed' && failed.data.error.message).toContain('EACCES: permission denied')

    command = `node ${script} --latest`
    const checked = checks
    const started = await harness.instances.update('claude')
    expect(started).toMatchObject({ instanceId: 'claude', kind: 'update' })
    await waitFor(() => phase(started.operationId, 'completed'), 10_000)
    // The very executable the instance runs, with the command's arguments.
    expect(spawned).toEqual([[process.execPath, script, '--fail'], [process.execPath, script, '--latest']])
    expect(readFileSync(marker, 'utf8')).toBe('--latest')
    // Checked again afterwards, so the new version shows without a click on Check again.
    await waitFor(() => checks > checked)
    expect((await harness.instances.snapshots(device)).find((entry) => entry.instanceId === 'claude')?.update).toBeUndefined()
    stops()
    harness.stop()
  })

  it('an owner command that succeeds but leaves the version as it was fails: it updated another copy', async () => {
    const fetchImpl = vi.fn(async () => response('2.2.0')) as unknown as typeof fetch
    const dir = home()
    const latest = new LatestVersionCache(dir, { fetchImpl })
    await latest.refresh({ kind: 'npm', package: '@anthropic-ai/claude-code' })
    const script = join(dir, 'update.js')
    // Exits 0, as npm does after updating a copy under another prefix.
    writeFileSync(script, 'process.exit(0)')
    const base = adapterDriver(fake('claude'), { runtime: { managed: () => ({ path: process.execPath, version: '2.1.0' }), auth: async () => ({ state: 'signed_in' }) } })
    const driver: HarnessDriver = { ...base, latestVersion: { kind: 'npm', package: '@anthropic-ai/claude-code' }, updateCommand: () => `node ${script}` }
    const harness = testHarness({ drivers: [adapterDriver(pi()), driver, adapterDriver(fake('codex')), adapterDriver(fake('antigravity'))], instances: instances(), profileHome: dir, latest })
    const events: HarnessGatewayEvent[] = []
    harness.instances.subscribe((event) => events.push(event))
    await harness.instances.snapshots(device)
    const started = await harness.instances.update('claude')
    const failed = () => events.find((event) => event.type === 'operation' && event.data.operationId === started.operationId && event.data.phase === 'failed')
    await waitFor(() => Boolean(failed()), 10_000)
    const event = failed()
    expect(event?.type === 'operation' && event.data.phase === 'failed' && event.data.error.message).toMatch(/^Still 2\.1\.0 after /)
    harness.stop()
  })

  it.skipIf(process.platform === 'win32')('an npm update runs with the PATH read after the entry was made, so npm and the Node it names are found', async () => {
    const fetchImpl = vi.fn(async () => response('2.2.0')) as unknown as typeof fetch
    const dir = home()
    const latest = new LatestVersionCache(dir, { fetchImpl })
    await latest.refresh({ kind: 'npm', package: '@anthropic-ai/claude-code' })
    // The login shell's folder: a stand-in `npm` whose `#!/usr/bin/env` interpreter is found only there.
    const shellBin = join(dir, 'shell-bin')
    mkdirSync(shellBin)
    symlinkSync(process.execPath, join(shellBin, 'mousse-test-node'))
    const marker = join(dir, 'updated.txt')
    writeFileSync(join(shellBin, 'npm'), `#!/usr/bin/env mousse-test-node\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' '))\n`)
    chmodSync(join(shellBin, 'npm'), 0o755)
    // Mousse's own PATH has neither.
    const empty = join(dir, 'empty-bin')
    mkdirSync(empty)
    const inherited = process.env.PATH
    process.env.PATH = empty
    let release!: () => void
    const captured = new Promise<void>((resolve) => { release = resolve })
    const base = adapterDriver(fake('claude'), { runtime: { managed: () => ({ path: process.execPath, version: existsSync(marker) ? '2.2.0' : '2.1.0' }), auth: async () => ({ state: 'signed_in' }) } })
    const driver: HarnessDriver = { ...base, latestVersion: { kind: 'npm', package: '@anthropic-ai/claude-code' }, updateCommand: () => 'npm install -g @anthropic-ai/claude-code@latest' }
    let harness: ReturnType<typeof testHarness> | undefined
    try {
      harness = testHarness({
        drivers: [adapterDriver(pi()), driver, adapterDriver(fake('codex')), adapterDriver(fake('antigravity'))],
        instances: instances(),
        profileHome: dir,
        latest,
        // The reading arrives only once the test lets it.
        shellPath: async () => {
          await captured
          return { entries: [shellBin], source: 'login_shell' }
        }
      })
      // The entry exists first, with no PATH reading yet; then the reading arrives.
      harness.findBinaryFor('claude')
      release()
      const events: HarnessGatewayEvent[] = []
      harness.instances.subscribe((event) => events.push(event))
      expect((await harness.instances.snapshots(device)).find((entry) => entry.instanceId === 'claude')?.update?.kind).toBe('advisory')
      const started = await harness.instances.update('claude')
      const ended = () => events.find((event) => event.type === 'operation' && event.data.operationId === started.operationId && (event.data.phase === 'completed' || event.data.phase === 'failed'))
      await waitFor(() => Boolean(ended()), 10_000)
      const event = ended()
      expect(event?.type === 'operation' && event.data.phase === 'failed' ? event.data.error.message : 'completed').toBe('completed')
      expect(readFileSync(marker, 'utf8')).toBe('install -g @anthropic-ai/claude-code@latest')
    } finally {
      harness?.stop()
      if (inherited === undefined) delete process.env.PATH
      else process.env.PATH = inherited
    }
  })

  it('two entries on one executable update it once: the second Update joins the first, and neither is checked while it is replaced', async () => {
    const fetchImpl = vi.fn(async () => response('2.2.0')) as unknown as typeof fetch
    const dir = home()
    const latest = new LatestVersionCache(dir, { fetchImpl })
    await latest.refresh({ kind: 'npm', package: '@anthropic-ai/claude-code' })
    // The owner's updater waits until the test lets it finish, then records one run.
    const runs = join(dir, 'runs.txt')
    const go = join(dir, 'go')
    const script = join(dir, 'update.js')
    writeFileSync(script, `const fs = require('node:fs'); const wait = () => fs.existsSync(${JSON.stringify(go)}) ? fs.appendFileSync(${JSON.stringify(runs)}, 'run\\n') : setTimeout(wait, 20); wait()`)
    let replacing = false
    let checksWhileReplacing = 0
    const held: boolean[] = []
    const released: number[] = []
    const base = adapterDriver(fake('claude'), {
      runtime: {
        managed: () => ({ path: process.execPath, version: existsSync(runs) ? '2.2.0' : '2.1.0' }),
        auth: async () => {
          if (replacing) checksWhileReplacing += 1
          return { state: 'signed_in' }
        },
        holdExecutable: (on) => void held.push(on),
        // How many holds came first: each entry is held before its processes are closed (Windows only).
        releaseExecutable: async () => void released.push(held.length)
      }
    })
    const driver: HarnessDriver = {
      ...base,
      multiInstance: true,
      privateHome: true,
      decodeConfig: (raw) => decodeInstanceConfig(raw, { privateHome: true }),
      latestVersion: { kind: 'npm', package: '@anthropic-ai/claude-code' },
      updateCommand: () => `node ${script}`
    }
    const harness = testHarness({ drivers: [adapterDriver(pi()), driver, adapterDriver(fake('codex')), adapterDriver(fake('antigravity'))], instances: instances(), profileHome: dir, latest })
    const { instanceId: second } = await harness.instances.add({ driver: 'claude', config: { displayName: 'Work' } })
    const events: HarnessGatewayEvent[] = []
    harness.instances.subscribe((event) => events.push(event))
    let spawned = 0
    const stops = observeHarnessSpawns((entry) => {
      if (entry.purpose === 'update') spawned += 1
    })
    const phase = (operationId: string, wanted: string) =>
      events.some((event) => event.type === 'operation' && event.data.operationId === operationId && event.data.phase === wanted)
    const offered = (await harness.instances.snapshots(device)).filter((entry) => entry.update?.kind === 'advisory').map((entry) => entry.instanceId)
    expect(offered.sort()).toEqual(['claude', second].sort())

    const first = await harness.instances.update('claude')
    // Both entries hold the executable once the command is about to replace it.
    await waitFor(() => held.length === 2)
    expect(held).toEqual([true, true])
    replacing = true
    // A check of the other entry meanwhile keeps what it found: the file may be missing mid-swap.
    expect((await harness.instances.recheck(second)).binary?.path).toBe(process.execPath)
    const joined = await harness.instances.update(second)
    expect(joined).toMatchObject({ instanceId: second, kind: 'update' })
    expect(checksWhileReplacing).toBe(0)
    replacing = false
    writeFileSync(go, '')
    await waitFor(() => phase(first.operationId, 'completed') && phase(joined.operationId, 'completed'), 10_000)
    expect(readFileSync(runs, 'utf8')).toBe('run\n')
    expect(spawned).toBe(1)
    expect(held).toEqual([true, true, false, false])
    expect(released).toEqual(process.platform === 'win32' ? [2, 2] : [])
    stops()
    harness.stop()
  })

  it('a current install and a driver without a source show no update, and nothing is fetched for them', async () => {
    const fetchImpl = vi.fn(async () => response('9.9.9')) as unknown as typeof fetch
    const dir = home()
    const current = adapterDriver(fake('antigravity'), { runtime: { managed: () => ({ path: process.execPath, version: '1.1.0' }), auth: async () => ({ state: 'signed_in' }) } })
    const driver: HarnessDriver = { ...current, canInstall: true, latestVersion: { kind: 'pinned', version: '1.1.0' } }
    const harness = testHarness({
      drivers: [adapterDriver(pi()), adapterDriver(fake('claude')), adapterDriver(fake('codex')), driver],
      instances: instances(),
      profileHome: dir,
      latest: new LatestVersionCache(dir, { fetchImpl })
    })
    const snapshots = await harness.instances.snapshots(device)
    expect(snapshots.filter((entry) => entry.update)).toEqual([])
    await expect(harness.instances.update('antigravity')).rejects.toMatchObject({ code: 'unsupported' })
    expect(fetchImpl).not.toHaveBeenCalled()
    harness.stop()
  })
})

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('harness gateway: a driver whose home depends on its setup (managed Codex)', () => {
  /** A Codex-like driver: `managed` must run in a private home, the user's own setup never does. */
  const setupDriver = (runtime: Partial<DriverRuntime> = {}): HarnessDriver => {
    const base = adapterDriver(fake('codex'), { runtime })
    return {
      ...base,
      multiInstance: true,
      privateHome: true,
      privateHomeFor: (config) => (config.setup === 'managed' ? 'required' : 'forbidden'),
      decodeConfig: (raw) => {
        const managed = raw?.setup === 'managed'
        const config = decodeInstanceConfig(raw, { privateHome: managed })
        return managed ? { ...config, setup: 'managed', home: 'private' } : config
      }
    }
  }
  const empty = () => instances({})

  it('a managed entry is added with a private home and never as the own setup; the own setup never gets one', async () => {
    const harness = testHarness({ drivers: [adapterDriver(pi()), setupDriver()], instances: empty(), profileHome: home() })
    const managed = await harness.instances.add({ driver: 'codex', config: { setup: 'managed', home: 'default' } })
    expect(managed).toMatchObject({ builtIn: false, config: { home: 'private', setup: 'managed' } })
    expect(managed.instanceId).not.toBe('codex')
    // Only one entry runs on the user's own setup (the seeded `codex`); another managed one is fine.
    await expect(harness.instances.add({ driver: 'codex', config: { setup: 'existing' } })).rejects.toMatchObject({ code: 'unsupported' })
    expect(await harness.instances.add({ driver: 'codex', config: { setup: 'managed', displayName: 'Second' } })).toMatchObject({ config: { home: 'private' } })
    // Removed and added back, the user's own Codex takes its usual id and their home, beside the managed ones.
    await harness.instances.remove('codex')
    const own = await harness.instances.add({ driver: 'codex', config: { setup: 'existing', home: 'private' } })
    expect(own).toMatchObject({ instanceId: 'codex', builtIn: true, config: { home: 'default' } })
  })

  it('patching the home against the setup, or the setup itself, fails unsupported', async () => {
    const harness = testHarness({ drivers: [adapterDriver(pi()), setupDriver()], instances: empty(), profileHome: home() })
    const managed = await harness.instances.add({ driver: 'codex', config: { setup: 'managed' } })
    await expect(harness.instances.configure(managed.instanceId, { home: 'default' })).rejects.toMatchObject({ code: 'unsupported' })
    await expect(harness.instances.configure(managed.instanceId, { setup: 'existing' })).rejects.toMatchObject({ code: 'unsupported' })
    // The built-in entry is the user's own setup; it never becomes a managed one.
    await expect(harness.instances.configure('codex', { setup: 'managed' })).rejects.toMatchObject({ code: 'unsupported' })
    expect((await harness.instances.configure('codex', { setup: 'existing', displayName: 'Mine' })).displayName).toBe('Mine')
  })

  it('a runtime pinned to the Mousse install refuses launch settings', async () => {
    const harness = testHarness({ drivers: [adapterDriver(pi()), setupDriver({ pinned: () => ({ version: '0.162.1' }) })], instances: empty(), profileHome: home() })
    const managed = await harness.instances.add({ driver: 'codex', config: { setup: 'managed' } })
    for (const patch of [{ binaryPath: '/usr/bin/codex' }, { args: ['--x'] }, { env: { A: '1' } }])
      await expect(harness.instances.configure(managed.instanceId, patch)).rejects.toMatchObject({ code: 'unsupported' })
  })

  it('an added existing-setup entry cannot be patched to a private home', async () => {
    const source = instances({ 'codex:mine': { driver: 'codex', enabled: true, config: { setup: 'existing' } } })
    const harness = testHarness({ drivers: [adapterDriver(pi()), setupDriver()], instances: source, profileHome: home() })
    await expect(harness.instances.configure('codex:mine', { home: 'private' })).rejects.toMatchObject({ code: 'unsupported' })
  })

  it('binding fixes `default` to the first listed model; a reordered listing changes nothing already bound', async () => {
    let listing = ['gpt-a', 'gpt-b']
    const harness = testHarness({
      drivers: [adapterDriver(pi()), setupDriver({ models: () => listing.map((id) => ({ id, label: id })), concreteModel: (model) => (model === 'default' ? listing[0] : model) })],
      instances: empty(),
      profileHome: home()
    })
    const { instanceId } = await harness.instances.add({ driver: 'codex', config: { setup: 'managed' } })
    const resolved = harness.resolveStored({ instanceId, llmProvider: '', model: 'default' }, { purpose: 'turn' })
    const bound = await harness.bind(resolved, { mode: 'agent' })
    expect(bound.model).toBe('gpt-a')
    listing = ['gpt-b', 'gpt-a']
    expect(harness.selectionOf(bound).model).toBe('gpt-a')
    expect((await harness.bind(resolved, { mode: 'agent' })).model).toBe('gpt-b')
    listing = []
    await expect(harness.bind(resolved, { mode: 'agent' })).rejects.toMatchObject({ code: 'model_unavailable' })
    expect((await harness.bind(harness.resolveStored({ instanceId, llmProvider: '', model: 'gpt-x' }, { purpose: 'turn' }), { mode: 'agent' })).model).toBe('gpt-x')
  })

  it('removal awaits the credential deletion before the folder goes, and keeps the entry when it fails', async () => {
    const profileHome = home()
    let fail = true
    let instanceId = ''
    const order: string[] = []
    const harness = testHarness({
      drivers: [adapterDriver(pi()), setupDriver({
        deleteCredentials: async () => {
          order.push(`delete:${existsSync(join(instanceStateDir(profileHome, instanceId), 'chatgpt.db'))}`)
          await new Promise((resolve) => setTimeout(resolve, 20))
          if (fail) throw new Error('The chats could not be stopped.')
          order.push('deleted')
        }
      })],
      instances: empty(),
      profileHome
    })
    instanceId = (await harness.instances.add({ driver: 'codex', config: { setup: 'managed' } })).instanceId
    writeFileSync(join(instanceStateDir(profileHome, instanceId), 'chatgpt.db'), '')
    await expect(harness.instances.remove(instanceId)).rejects.toMatchObject({ code: 'operation_busy' })
    expect(Object.keys(harness.instanceMap.list())).toContain(instanceId)
    expect(existsSync(join(instanceStateDir(profileHome, instanceId), 'chatgpt.db'))).toBe(true)
    fail = false
    await harness.instances.remove(instanceId)
    expect(order).toEqual(['delete:true', 'delete:true', 'deleted'])
    await waitFor(() => !existsSync(instanceStateDir(profileHome, instanceId)))
  })

  it('a sign-in that succeeded with a warning reports it on completion', async () => {
    const harness = testHarness({
      drivers: [adapterDriver(pi()), setupDriver({ signIn: async () => ({ success: true, warning: 'Your previous sign-in is still waiting to be revoked.' }) })],
      instances: empty(),
      profileHome: home()
    })
    const { instanceId } = await harness.instances.add({ driver: 'codex', config: { setup: 'managed' } })
    const events: HarnessGatewayEvent[] = []
    harness.instances.subscribe((event) => events.push(event))
    await harness.instances.signIn(instanceId)
    await waitFor(() => events.some((event) => event.type === 'operation' && event.data.phase === 'completed'))
    const completed = events.find((event) => event.type === 'operation' && event.data.phase === 'completed')
    expect(completed?.type === 'operation' ? completed.data : undefined).toMatchObject({ phase: 'completed', warning: 'Your previous sign-in is still waiting to be revoked.' })
  })

  it('a completed sign-in, and a sign-out, reach clients as a snapshots event with the new sign-in, without a recheck', async () => {
    let signedIn = false
    const harness = testHarness({
      drivers: [adapterDriver(pi()), setupDriver({
        auth: async () => (signedIn ? { state: 'signed_in', account: { id: 'acct-1', label: 'Connection 1' } } : { state: 'signed_out' }),
        signIn: async () => {
          signedIn = true
          return { success: true }
        },
        signOut: async () => {
          signedIn = false
        }
      })],
      instances: empty(),
      profileHome: home()
    })
    const { instanceId } = await harness.instances.add({ driver: 'codex', config: { setup: 'managed' } })
    const events: HarnessGatewayEvent[] = []
    harness.instances.subscribe((event) => events.push(event))
    const authIn = (event: HarnessGatewayEvent) => (event.type === 'snapshots' ? event.data.snapshots.find((entry) => entry.instanceId === instanceId)?.auth : undefined)
    await waitFor(() => events.some((event) => authIn(event)?.state === 'signed_out'))
    await harness.instances.signIn(instanceId)
    await waitFor(() => events.some((event) => authIn(event)?.state === 'signed_in'))
    const completedAt = events.findIndex((event) => event.type === 'operation' && event.data.phase === 'completed')
    const signedInAt = events.findIndex((event) => authIn(event)?.state === 'signed_in')
    expect(completedAt).toBeGreaterThanOrEqual(0)
    expect(authIn(events[signedInAt]!)).toMatchObject({ state: 'signed_in', account: { label: 'Connection 1' } })
    events.length = 0
    await harness.instances.signOut(instanceId)
    await waitFor(() => events.some((event) => authIn(event)?.state === 'signed_out'))
    harness.stop()
  })
})

describe('harness gateway: the removed Pi engine setting', () => {
  it('takes an engine key from an older client over the protocol, and drops it', () => {
    expect(asInstanceConfigPatch({ engine: 'legacy' })).toEqual({})
    expect(asInstanceConfigPatch({ engine: 'fast', displayName: 'Router' })).toEqual({ displayName: 'Router' })
  })
})

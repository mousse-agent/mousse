import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { methods, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AntigravityProviderService } from '../../src/mms/harness/acp/presets/antigravity/AntigravityProviderService'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { PiStubAdapter } from '../support/piStub'
import type { ProviderAdapter, TurnResult } from '../../src/mms/harness/adapter'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import type { HarnessGatewayEvent } from '../../src/mms/harness/gateway'
import { decodeInstanceConfig, type DriverRuntime, type HarnessDriver } from '../../src/mms/harness/driver'
import { instanceStateDir } from '../../src/mms/harness/instances'
import { LatestVersionCache } from '../../src/mms/harness/latest'
import { observeHarnessSpawns } from '../../src/mms/harness/spawn'
import type { ProviderDriverKind } from '../../src/shared/providerInstances'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'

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
  it('requires an instance and ignores the provider name for routing', () => {
    const { harness } = full()
    expect(codeOf(() => harness.resolveStored({ llmProvider: 'claude-subscription', model: 'm' } as never, { purpose: 'turn' }))).toBe('no_model_selected')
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
      sink: { text: noop, thinking: noop, tool: noop, nativeMessages: noop, compaction: noop, retry: noop, progress: noop, usage: noop, providerRef: noop, providerMetrics: noop, lineEdits: noop },
      control: { delivery: noDelivery(), heartbeat: noop },
      host: { tools: {}, context: { recoverOverflow: () => null, prepareNativeContext: () => null, headEntryIdAfterTurn: () => '' } }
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

  it.each([false, true])('ends a picture being made on an entry that is turned off, for a turn on any other, as one that may have been made (its settings changed meanwhile: %s)', async (changed) => {
    let sent!: () => void
    const asked = new Promise<void>((resolve) => { sent = resolve })
    const codex = adapterDriver(fake('codex'), {
      runtime: {
        imageModels: () => [{ id: 'gpt-image-2', label: 'GPT Image 2', price: { input: 0, output: 0 } }],
        generateImage: (_spec, signal) => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
          sent()
        })
      }
    })
    const harness = testHarness({ drivers: [adapterDriver(pi()), codex], instances: instances(), profileHome: home() })
    const picture = harness.generateImage({ instanceId: 'codex', model: 'gpt-image-2', prompt: 'A fox' }).catch((error: unknown) => error)
    await asked
    if (changed) {
      await harness.instances.configure('codex', { env: { A: '1' } })
      // Used again: a new runtime is built, and the one making the picture is kept until it ends.
      expect(harness.imageModels('codex')).toHaveLength(1)
    }
    await harness.instances.setEnabled('codex', false)
    expect(await picture).toMatchObject({ kind: 'no_answer' })
  })

  it('keeps unknown stored records and fields untouched', async () => {
    let stored: unknown = { future: { driver: 'acp', enabled: true, config: { x: 1 } }, claude: { driver: 'claude', enabled: true, extra: 'kept' } }
    const source = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
    const harness = testHarness({ adapters: [pi(), fake('claude')], instances: source, profileHome: home() })
    await harness.instances.setEnabled('claude', false)
    expect(stored).toMatchObject({ future: { driver: 'acp', enabled: true, config: { x: 1 } }, claude: { driver: 'claude', enabled: false, extra: 'kept' } })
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
                  if (method === methods.agent.session.new && !signedIn) throw RequestError.authRequired()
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
      vi.spyOn(service as unknown as { runtime: () => unknown }, 'runtime').mockReturnValue({ binary: join(dir, 'agy'), source: 'manual' })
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
        await waitFor(() => flow.operation().some((data) => data.phase === 'progress' && data.message === 'Starting Google sign-in…'))
        // Waiting on Google: starting, with no field to paste into yet.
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
  })

})

describe('harness gateway: update available', () => {
  const device = { kind: 'device' } as const
  const response = (version: string) => new Response(JSON.stringify({ version }), { status: 200 })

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
})

/**
 * An owner's update of a CLI replaced in place (here a package manager's copy) waits for the chats on it. Inputs that
 * change the outcome: chats that keep overlapping, chats that all end, a newer version arriving another way, Cancel,
 * and a chat that starts while the command replaces the files. The "CLI" is Node; its update command is a Node script
 * (`hand-authored`) that records a run and writes the new version once the test lets it.
 */
describe('harness gateway: an update that waits for chats', () => {
  const device = { kind: 'device' } as const
  const noop = () => {}

  async function fixture(options: { waitMs?: number } = {}) {
    const dir = home()
    const latest = new LatestVersionCache(dir, { fetchImpl: vi.fn(async () => new Response(JSON.stringify({ version: '2.2.0' }), { status: 200 })) as unknown as typeof fetch })
    await latest.refresh({ kind: 'npm', package: '@anthropic-ai/claude-code' })
    const versionFile = join(dir, 'version.txt')
    const runs = join(dir, 'runs.txt')
    const go = join(dir, 'go')
    const script = join(dir, 'update.js')
    const pidFile = join(dir, 'updater.pid')
    writeFileSync(script, `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); const wait = () => fs.existsSync(${JSON.stringify(go)}) ? (fs.appendFileSync(${JSON.stringify(runs)}, 'run\\n'), fs.writeFileSync(${JSON.stringify(versionFile)}, '2.2.0')) : setTimeout(wait, 20); wait()`)
    // Each chat runs until the test ends it.
    const reached: string[] = []
    const finishers = new Map<string, () => void>()
    const adapter: ProviderAdapter = {
      ...fake('claude'),
      startTurn: async (input) => {
        reached.push(input.attemptId)
        await new Promise<void>((resolve) => finishers.set(input.attemptId, resolve))
        return { text: 'ok', aborted: false, modelName: input.model, totalResponseTimeMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextSignature: 's', nativeMessages: [] } as unknown as TurnResult
      }
    }
    const base = adapterDriver(adapter, {
      runtime: {
        managed: () => ({ path: process.execPath, version: existsSync(versionFile) ? readFileSync(versionFile, 'utf8') : '2.1.0' }),
        auth: async () => ({ state: 'signed_in' })
      }
    })
    const driver: HarnessDriver = { ...base, latestVersion: { kind: 'npm', package: '@anthropic-ai/claude-code' }, updateCommand: () => `node ${script}` }
    const harness = testHarness({
      drivers: [adapterDriver(pi()), driver, adapterDriver(fake('codex')), adapterDriver(fake('antigravity'))],
      instances: instances(),
      profileHome: dir,
      latest,
      ...(options.waitMs !== undefined ? { ownerUpdateWaitMs: options.waitMs } : {})
    })
    const events: HarnessGatewayEvent[] = []
    harness.instances.subscribe((event) => events.push(event))
    expect((await harness.instances.snapshots(device)).find((entry) => entry.instanceId === 'claude')?.update?.kind).toBe('advisory')
    const binding = await harness.bind(harness.resolveStored({ instanceId: 'claude', llmProvider: '', model: 'm' }, { purpose: 'turn' }), { mode: 'agent' })
    /** Starts a chat; `running` resolves once it reached the runtime. */
    const chat = (name: string) => {
      const handle = harness.startTurn({
        binding,
        input: { runId: name, attemptId: name, threadId: name, cwd: null, instanceId: 'claude', model: 'm', llmProvider: 'claude-subscription', modelPinned: true, mode: 'agent', prompt: 'hi', messages: [], signal: new AbortController().signal },
        sink: { text: noop, thinking: noop, tool: noop, nativeMessages: noop, compaction: noop, retry: noop, progress: noop, usage: noop, providerRef: noop, providerMetrics: noop, lineEdits: noop },
        control: { delivery: noDelivery(), heartbeat: noop },
        host: { tools: {}, context: { recoverOverflow: () => null, prepareNativeContext: () => null, headEntryIdAfterTurn: () => '' } }
      })
      return {
        result: handle.result,
        running: () => waitFor(() => reached.includes(name), 5_000),
        finish: async () => {
          await waitFor(() => finishers.has(name), 5_000)
          finishers.get(name)!()
          await handle.result
        }
      }
    }
    const operation = (operationId: string) => events.flatMap((event) => (event.type === 'operation' && event.data.operationId === operationId ? [event.data] : []))
    const ended = (operationId: string) => operation(operationId).find((event) => event.phase === 'completed' || event.phase === 'failed' || event.phase === 'cancelled')
    const ran = () => (existsSync(runs) ? readFileSync(runs, 'utf8') : '')
    return { harness, chat, operation, ended, ran, reached, go, versionFile, pidFile }
  }

  it('chats that keep overlapping do not hold it forever: past the limit it fails and says why, and no chat waited for it', async () => {
    const { harness, chat, operation, ended, ran } = await fixture({ waitMs: 300 })
    const first = chat('first')
    await first.running()
    const started = await harness.instances.update('claude')
    await waitFor(() => operation(started.operationId).some((event) => event.phase === 'progress'))
    // A new chat starts at once while the update waits, then the first ends: one chat always runs.
    const second = chat('second')
    await second.running()
    await first.finish()
    await waitFor(() => Boolean(ended(started.operationId)), 5_000)
    // It said what it waited for, as a wait that can be cancelled.
    expect(operation(started.operationId)[0]).toMatchObject({ phase: 'progress', message: 'Waiting for 1 chat to finish', waiting: true })
    expect(ended(started.operationId)).toMatchObject({ phase: 'failed', error: { message: expect.stringMatching(/ is still in use by 1 chat\. Try again when it finishes\.$/) } })
    expect(ran()).toBe('')
    await second.finish()
    harness.stop()
  })

  it('runs once the chats end, cannot be cancelled while it replaces the CLI, and a chat that starts meanwhile waits for it', async () => {
    const { harness, chat, operation, ended, ran, reached, go } = await fixture()
    const first = chat('first')
    await first.running()
    const started = await harness.instances.update('claude')
    await waitFor(() => operation(started.operationId).some((event) => event.phase === 'progress'))
    await first.finish()
    await waitFor(() => operation(started.operationId).some((event) => event.phase === 'progress' && event.message.startsWith('Running ')), 5_000)
    expect(operation(started.operationId).at(-1)).not.toHaveProperty('waiting')
    // A Cancel that arrives now is refused: the command is never stopped halfway through replacing the files.
    expect(await harness.instances.cancelInstall(started.operationId)).toBe(false)
    // The command is replacing the files: this chat reaches the runtime only once it ended.
    const late = chat('late')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(reached).toEqual(['first'])
    writeFileSync(go, '')
    await late.running()
    await waitFor(() => Boolean(ended(started.operationId)), 10_000)
    expect(ended(started.operationId)).toMatchObject({ phase: 'completed' })
    expect(ran()).toBe('run\n')
    await late.finish()
    harness.stop()
  })

  it.skipIf(process.platform === 'win32')('shutting down still stops a command that refuses a user\'s Cancel', async () => {
    const { harness, operation, pidFile } = await fixture()
    const started = await harness.instances.update('claude')
    await waitFor(() => operation(started.operationId).some((event) => event.phase === 'progress' && event.message.startsWith('Running ')) && existsSync(pidFile), 5_000)
    expect(await harness.instances.cancelInstall(started.operationId)).toBe(false)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    const alive = () => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    expect(alive()).toBe(true)
    await harness.stop()
    await waitFor(() => !alive(), 5_000)
  })

  it('ends as updated when the CLI reaches a newer version another way while it waits, without running the command', async () => {
    const { harness, chat, operation, ended, ran, versionFile } = await fixture()
    const first = chat('first')
    await first.running()
    const started = await harness.instances.update('claude')
    await waitFor(() => operation(started.operationId).some((event) => event.phase === 'progress'))
    // Updated in a terminal; Mousse's next check sees it.
    writeFileSync(versionFile, '2.2.0')
    await harness.instances.recheck('claude')
    await waitFor(() => Boolean(ended(started.operationId)), 5_000)
    expect(ended(started.operationId)).toMatchObject({ phase: 'completed' })
    expect(ran()).toBe('')
    await first.finish()
    harness.stop()
  })

  it('Cancel ends the wait at once, and the chat runs on', async () => {
    const { harness, chat, operation, ended, ran } = await fixture()
    const first = chat('first')
    await first.running()
    const started = await harness.instances.update('claude')
    await waitFor(() => operation(started.operationId).some((event) => event.phase === 'progress'))
    expect(await harness.instances.cancelInstall(started.operationId)).toBe(true)
    await waitFor(() => Boolean(ended(started.operationId)))
    expect(ended(started.operationId)).toMatchObject({ phase: 'cancelled' })
    expect(ran()).toBe('')
    await first.finish()
    await expect(first.result).resolves.toMatchObject({ aborted: false })
    harness.stop()
  })
})

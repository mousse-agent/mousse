import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProfileServices } from '../src/mms/MmsProfileServices'
import { dispatchMethod } from '../src/mms/protocol/handlers'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { ScheduledJobService } from '../src/mms/scheduled/ScheduledJobService'
import { ScheduledJobStore } from '../src/mms/scheduled/ScheduledJobStore'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { OwnedWorkBarrier } from '../src/mms/execution/OwnedWorkBarrier'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}
const roots: string[] = []
const previousHome = process.env.MOUSSE_HOME
function ownedRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'mousse-profile-drain-'))
  roots.push(root)
  process.env.MOUSSE_HOME = root
  return root
}
afterEach(() => {
  vi.restoreAllMocks()
  if (previousHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previousHome
  for (const root of roots.splice(0)) {
    const path = relative(realpathSync(tmpdir()), realpathSync(root))
    if (isAbsolute(path) || !path.startsWith('mousse-profile-drain-') || path.includes('..')) throw new Error('Unexpected fixture root')
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

describe('profile drain and durable scheduler ownership', () => {
  it('retains a composed failed close and removes the profile only after retry succeeds', async () => {
    vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
    const root = ownedRoot(), home = join(root, 'home')
    const main = await MousseMainService.create({ homeDir: home, repoRoot: root, requireOwnership: false })
    const host = main.getInstallationHost()!, profile = host.manager.create({ displayName: 'Close retry', slug: 'close-retry' })
    const services = await host.getProfileServices(profile.id)
    const close = vi.spyOn(services.scheduled, 'shutdown').mockRejectedValueOnce(new Error('owned close failed'))
    try {
      await expect(host.remove(profile.id, profile.revision)).rejects.toThrow(/Failed to drain profile services/)
      expect(host.getLive(profile.id)).toBe(services)
      expect(existsSync(services.getProfileHomeDir())).toBe(true)

      await host.remove(profile.id, profile.revision)
      expect(close).toHaveBeenCalledTimes(2)
      expect(host.getLive(profile.id)).toBeUndefined()
    } finally {
      await main.stop()
    }
  }, 20_000)

  it('keeps the network database open until the network engine, whose rows are in it, has stopped', async () => {
    vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
    const root = ownedRoot(), home = join(root, 'home')
    const main = await MousseMainService.create({ homeDir: home, repoRoot: root, requireOwnership: false })
    const host = main.getInstallationHost()!, profile = host.manager.create({ displayName: 'Engine order', slug: 'engine-order' })
    const services = await host.getProfileServices(profile.id)
    const db = services.net.runtime().db.database
    const engineStopping = deferred(), release = deferred()
    const stopEngine = services.netEngine.stop.bind(services.netEngine)
    vi.spyOn(services.netEngine, 'stop').mockImplementation(async () => {
      engineStopping.resolve()
      await release.promise
      await stopEngine()
    })
    const shutdown = vi.spyOn(services.net, 'shutdown')
    try {
      const stopping = services.stop()
      // Every cleanup of the profile has started by now; the engine is still stopping.
      await engineStopping.promise
      expect(shutdown).not.toHaveBeenCalled()
      expect(db.prepare('SELECT 1 AS one').get()).toEqual({ one: 1 })
      release.resolve()
      await stopping
      expect(() => db.prepare('SELECT 1').get()).toThrow(/not open/)
    } finally {
      release.resolve()
      await main.stop()
    }
  }, 20_000)

  it('fences and retains actual MCP discovery and profile request owners before profile removal', async () => {
    vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
    const root = ownedRoot(), home = join(root, 'home')
    const main = await MousseMainService.create({ homeDir: home, repoRoot: root, requireOwnership: false })
    const host = main.getInstallationHost()!, profile = host.manager.create({ displayName: 'Owned integration', slug: 'owned-integration' })
    const services = await host.getProfileServices(profile.id), profileRoot = services.getProfileHomeDir()
    const discoveryEntered = deferred(), releaseDiscovery = deferred(), requestEntered = deferred(), releaseRequest = deferred()
    vi.spyOn(services.mcpRegistry, 'discover').mockImplementation(async () => {
      discoveryEntered.resolve(); await releaseDiscovery.promise
      writeFileSync(join(profileRoot, 'mcp-final.txt'), 'discovery settled')
      return { servers: [], sources: [], diagnostics: [] }
    })
    const request = services.runOwnedRequest('fixture.profileWrite', async () => {
      requestEntered.resolve(); await releaseRequest.promise
      writeFileSync(join(profileRoot, 'request-final.txt'), 'request settled')
      return { ok: true }
    })
    const discovery = services.mcpManager.listConfiguredServers()
    const originalStop = services.stop.bind(services)
    const stop = vi.spyOn(services, 'stop').mockImplementation(() => originalStop({ timeoutMs: 15 }))
    try {
      await Promise.all([discoveryEntered.promise, requestEntered.promise])
      await expect(host.remove(profile.id, profile.revision)).rejects.toMatchObject({ code: 'profile_busy' })
      expect(host.getLive(profile.id)).toBe(services)
      expect(host.manager.get(profile.id).status).toBe('active')
      await expect(host.getProfileServices(profile.id)).rejects.toMatchObject({ code: 'profile_draining' })
      expect(services.getOwnedActivity()).toMatchObject({ 'rpc:fixture.profileWrite': 1 })
      expect(services.getOwnedActivity().mcpWork).toBeGreaterThan(0)
      await expect(services.mcpManager.listConfiguredServers()).rejects.toMatchObject({ code: 'profile_draining' })
      await expect(Promise.resolve().then(() => services.runOwnedRequest('fixture.newRequest', async () => ({})))).rejects.toMatchObject({ code: 'profile_draining' })
      await expect(main.runOwnedRequest('fixture-peer', () => 'other profile remains live')).resolves.toBe('other profile remains live')
      releaseDiscovery.resolve(); await discovery
      releaseRequest.resolve(); await request
      expect(existsSync(profileRoot)).toBe(true)
      stop.mockRestore()
      await host.remove(profile.id, profile.revision)
      expect(host.getLive(profile.id)).toBeUndefined()
      expect(existsSync(profileRoot)).toBe(false)
      const moved = readdirSync(join(home, 'trash', 'profiles')).find((name) => name.startsWith(`${profile.id}-`))!
      expect(readFileSync(join(home, 'trash', 'profiles', moved, 'mcp-final.txt'), 'utf8')).toBe('discovery settled')
      expect(readFileSync(join(home, 'trash', 'profiles', moved, 'request-final.txt'), 'utf8')).toBe('request settled')
    } finally {
      releaseDiscovery.resolve(); releaseRequest.resolve(); stop.mockRestore()
      await Promise.allSettled([discovery, request]); await main.stop()
    }
  }, 20_000)

  it('awaits a cancelled scheduler tick, suppresses late output and interrupts every claimed job without spending repeat counts', async () => {
    const root = ownedRoot(), store = new ScheduledJobStore(MousseConfigStore.loadProfile(root))
    const projects = new ProjectManager(root), threads = new ThreadDataStore(projects, root)
    const target = threads.createThread('Owned scheduled target')
    const jobs = [0, 1].map((index) => store.createJob({ name: `Owned ${index}`, prompt: 'fixture', threadId: target.id,
      schedule: { kind: 'once', runAt: new Date(Date.now() + 60_000).toISOString() }, repeat: { times: 2, completed: 0 } }))
    for (const job of jobs) store.updateJob(job.id, { nextRunAt: '2000-01-01T00:00:00.000Z', state: 'scheduled' })
    const release = deferred()
    // Due jobs run concurrently, so both are in flight when the shutdown begins.
    const bothEntered = deferred()
    const runner = vi.fn(async () => {
      if (runner.mock.calls.length === jobs.length) bothEntered.resolve()
      await release.promise
      return { text: 'Must not append after shutdown', silent: false }
    })
    const service = new ScheduledJobService({ runIsolated: runner }, store, threads, projects)
    try {
      service.start(); await bothEntered.promise
      const first = service.shutdown({ timeoutMs: 10 })
      expect(service.shutdown()).toBe(first)
      await expect(first).rejects.toMatchObject({ code: 'profile_busy' })
      expect(service.getActiveCount()).toBe(jobs.length)
      expect(() => service.start()).toThrow('shutting down')
      expect(store.getJob(jobs[0].id)?.runClaim).toBeDefined()
      release.resolve(); await service.shutdown()
      expect(runner).toHaveBeenCalledTimes(jobs.length)
      expect(threads.loadThreadData(target.id).messages).toHaveLength(0)
      for (const job of jobs) {
        expect(store.getJob(job.id)).toMatchObject({ state: 'error', enabled: false, lastStatus: 'interrupted', repeat: { completed: 0 }, nextRunAt: null })
        expect(store.getJob(job.id)?.runClaim).toBeUndefined()
      }
      expect(service.getActiveCount()).toBe(0)
      expect(existsSync(join(root, 'scheduled', '.tick.lock'))).toBe(false)
    } finally { release.resolve(); await service.shutdown() }
  })

  it('does not let an interrupted stale claim overwrite a replacement owner', () => {
    const root = ownedRoot(), store = new ScheduledJobStore(MousseConfigStore.loadProfile(root))
    const job = store.createJob({ name: 'Owned recurring job', prompt: 'fixture', schedule: { kind: 'interval', minutes: 5 } })
    store.updateJob(job.id, { nextRunAt: '2000-01-01T00:00:00.000Z', state: 'scheduled' })
    const [claimed] = store.claimDueJobs()
    store.updateJob(job.id, { runClaim: { ...claimed.runClaim!, token: 'replacement-token' } })
    expect(store.interruptRun(job.id, claimed.runClaim!.token, 'stale shutdown')).toBeNull()
    expect(store.getJob(job.id)?.runClaim?.token).toBe('replacement-token')
    expect(store.interruptRun(job.id, 'replacement-token', 'owned shutdown')).toMatchObject({ lastStatus: 'interrupted', state: 'scheduled' })
  })

  it('retains exact scheduler claim ownership when interruption persistence fails and retries it', async () => {
    const root = ownedRoot(), store = new ScheduledJobStore(MousseConfigStore.loadProfile(root))
    const job = store.createJob({ name: 'Retry interruption', prompt: 'fixture', schedule: { kind: 'once', runAt: new Date(Date.now() + 60_000).toISOString() } })
    store.updateJob(job.id, { nextRunAt: '2000-01-01T00:00:00.000Z', state: 'scheduled' })
    const entered = deferred(), release = deferred()
    const service = new ScheduledJobService({ runIsolated: async () => {
      entered.resolve(); await release.promise
      return { text: 'late', silent: false }
    } }, store)
    const interruptRun = store.interruptRun.bind(store)
    let failPersistence = true
    vi.spyOn(store, 'interruptRun').mockImplementation((...args) => {
      if (failPersistence) throw new Error('fixture interruption write failed')
      return interruptRun(...args)
    })

    service.start(); await entered.promise
    const firstShutdown = service.shutdown()
    release.resolve()
    await expect(firstShutdown).rejects.toThrow('fixture interruption write failed')
    expect(store.getJob(job.id)).toMatchObject({ state: 'running' })
    expect(store.getJob(job.id)?.runClaim).toBeDefined()

    failPersistence = false
    await service.shutdown()
    expect(store.getJob(job.id)).toMatchObject({ state: 'error', lastStatus: 'interrupted', nextRunAt: null })
    expect(store.getJob(job.id)?.runClaim).toBeUndefined()
  })

  it('awaits a composing runtime and fences the original caller before archive', async () => {
    vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
    const root = ownedRoot(), main = await MousseMainService.create({ homeDir: join(root, 'home'), repoRoot: root, requireOwnership: false })
    const host = main.getInstallationHost()!, bob = host.manager.create({ displayName: 'Bob', slug: 'bob' })
    const entered = deferred(), release = deferred(), initialize = MmsProfileServices.prototype.initialize
    vi.spyOn(MmsProfileServices.prototype, 'initialize').mockImplementation(async function (this: MmsProfileServices) {
      await initialize.call(this)
      if (this.profileId === bob.id) { entered.resolve(); await release.promise }
    })
    const composing = host.getProfileServices(bob.id).catch((error: unknown) => error)
    let archive: Promise<unknown> | undefined
    try {
      await entered.promise
      archive = host.archive(bob.id, bob.revision)
      expect(host.manager.get(bob.id).status).toBe('active')
      await expect(host.getProfileServices(bob.id)).rejects.toMatchObject({ code: 'profile_draining' })
      release.resolve()
      expect(await composing).toMatchObject({ code: 'profile_draining' })
      await archive
      expect(host.manager.get(bob.id).status).toBe('archived')
      expect(host.getLive(bob.id)).toBeUndefined()
    } finally { release.resolve(); await Promise.allSettled([composing, archive]); await main.stop() }
  }, 20_000)

  it('restores a fresh runtime when a metadata revision wins during archive drain', async () => {
    vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
    const root = ownedRoot(), main = await MousseMainService.create({ homeDir: join(root, 'home'), repoRoot: root, requireOwnership: false })
    const host = main.getInstallationHost()!, bob = host.manager.create({ displayName: 'Bob', slug: 'bob' })
    const original = await host.getProfileServices(bob.id), release = deferred()
    const work = original.runOwnedRequest('fixture-held', () => release.promise)
    const archive = host.archive(bob.id, bob.revision).catch((error: unknown) => error)
    try {
      host.manager.update(bob.id, { displayName: 'Updated during drain' }, bob.revision)
      release.resolve(); await work
      expect(await archive).toMatchObject({ code: 'PROFILE_REVISION_CONFLICT' })
      const restored = await host.getProfileServices(bob.id)
      expect(restored).not.toBe(original)
      expect(host.manager.get(bob.id)).toMatchObject({ status: 'active', displayName: 'Updated during drain' })
      await expect(restored.runOwnedRequest('fixture-read', () => restored.projects.listProjects())).resolves.toEqual([])
      await expect(original.runOwnedRequest('fixture-stale', () => undefined)).rejects.toMatchObject({ code: 'profile_draining' })
    } finally { release.resolve(); await Promise.allSettled([work, archive]); await main.stop() }
  }, 20_000)

  it('opens a profile again by itself after its archive was refused, once the work that held it ends', async () => {
    vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
    const root = ownedRoot(), main = await MousseMainService.create({ homeDir: join(root, 'home'), repoRoot: root, requireOwnership: false })
    const host = main.getInstallationHost()!, bob = host.manager.create({ displayName: 'Bob', slug: 'bob' })
    const original = await host.getProfileServices(bob.id), release = deferred()
    // The archive gives up after a moment instead of 30 seconds.
    const waitForIdle = OwnedWorkBarrier.prototype.waitForIdle
    vi.spyOn(OwnedWorkBarrier.prototype, 'waitForIdle').mockImplementation(function (this: OwnedWorkBarrier, _timeoutMs, include) { return waitForIdle.call(this, 50, include) })
    const work = original.runOwnedRequest('fixture-held', () => release.promise)
    try {
      await expect(host.archive(bob.id, bob.revision)).rejects.toMatchObject({ code: 'profile_busy' })
      expect(host.manager.get(bob.id).status).toBe('active')
      // Its runtime is closing and still has the work: nothing opens a second one beside it.
      await expect(host.getProfileServices(bob.id)).rejects.toMatchObject({ code: 'profile_draining' })
      release.resolve(); await work
      const again = await vi.waitFor(() => host.getProfileServices(bob.id), { timeout: 8_000, interval: 50 })
      expect(again).not.toBe(original)
      await expect(again.runOwnedRequest('fixture-read', () => again.projects.listProjects())).resolves.toEqual([])
      await expect(host.archive(bob.id, bob.revision)).resolves.toMatchObject({ status: 'archived' })
    } finally { release.resolve(); await Promise.allSettled([work]); await main.stop() }
  }, 20_000)

  it('archives a profile while another computer waits on one of its runs', async () => {
    vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
    const root = ownedRoot(), main = await MousseMainService.create({ homeDir: join(root, 'home'), repoRoot: root, requireOwnership: false })
    const host = main.getInstallationHost()!, bob = host.manager.create({ displayName: 'Bob', slug: 'bob' })
    const services = await host.getProfileServices(bob.id)
    const thread = services.threads.createThread('Held')
    const sent = await services.runEngine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'r-1', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    const { runId } = sent
    const wait = services.runOwnedRequest('runs.wait', () => dispatchMethod({ mms: services } as never, 'runs.wait', { threadId: thread.id, runId }))
    try {
      const started = Date.now()
      await expect(host.archive(bob.id, bob.revision)).resolves.toMatchObject({ status: 'archived' })
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(await wait).toMatchObject({ status: 'timeout', run: { runId } })
    } finally { await Promise.allSettled([wait]); await main.stop() }
  }, 40_000)

  it('retains the installation lease through an already-admitted profile lifecycle action', async () => {
    vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
    const root = ownedRoot(), main = await MousseMainService.create({ homeDir: join(root, 'home'), repoRoot: root, requireOwnership: true })
    const host = main.getInstallationHost()!, bob = host.manager.create({ displayName: 'Bob', slug: 'bob' })
    await host.getProfileServices(bob.id)
    const entered = deferred(), release = deferred(), marker = join(root, 'lifecycle-action-finished.txt')
    const lifecycleAction = (host as any).withDrainedProfile(bob.id, async () => {
      entered.resolve(); await release.promise
      writeFileSync(marker, 'finished while installation-owned')
    }) as Promise<void>
    await entered.promise
    let stopSettled = false
    const stop = main.stop().finally(() => { stopSettled = true })
    try {
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(stopSettled).toBe(false)
      expect(main.getOwnerLease()).not.toBeNull()
      expect(existsSync(marker)).toBe(false)
      release.resolve()
      await Promise.all([lifecycleAction, stop])
      expect(readFileSync(marker, 'utf8')).toBe('finished while installation-owned')
      expect(main.getOwnerLease()).toBeNull()
    } finally {
      release.resolve(); await Promise.allSettled([lifecycleAction, stop]); await main.stop()
    }
  }, 20_000)
})

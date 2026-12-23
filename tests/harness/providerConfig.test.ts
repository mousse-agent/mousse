import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { claudeCodeDriver } from '../../src/mms/harness/drivers/claudeCode'
import { createHarnessGateway } from '../../src/mms/harness/gateway'
import { instanceStateDir } from '../../src/mms/harness/instances'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { ClaudeSubscriptionProviderService, claudeSubscriptionDir } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { saveClaudeSession, savedClaudeSession } from '../support/claudeSessions'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { LoginSession } from '../../src/mms/providers/LoginSession'
import {
  executable,
  readVendor,
  removeHome,
  startProfile,
  storedConfig,
  tempHome,
  writeVendor,
  type ProfileStore,
  type StartedProfile
} from './vendorProfile'

const homes: string[] = []
const running: StartedProfile[] = []
const cleanups: Array<() => void> = []

beforeEach(() => {
  // No CLI on PATH or in a home: nothing the user installed is ever found or started.
  const empty = tempHome('mousse-empty-home-')
  homes.push(empty)
  vi.stubEnv('PATH', '')
  vi.stubEnv('Path', '')
  vi.stubEnv('HOME', empty)
  vi.stubEnv('USERPROFILE', empty)
})

afterEach(() => {
  for (const profile of running.splice(0)) profile.stop()
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const home of homes.splice(0)) removeHome(home)
})

function home(): string {
  const dir = tempHome()
  homes.push(dir)
  return dir
}

function profileStore(): ProfileStore {
  return {
    instances: {
      antigravity: { driver: 'antigravity', enabled: true },
      claude: { driver: 'claude', enabled: true },
      codex: { driver: 'codex', enabled: true }
    },
    seedVersion: 1,
    writes: []
  }
}

function start(dir: string, store: ProfileStore): StartedProfile {
  const profile = startProfile(dir, store)
  running.push(profile)
  return profile
}

function stopAll(): void {
  for (const profile of running.splice(0)) profile.stop()
}

function restart(dir: string, store: ProfileStore): StartedProfile {
  stopAll()
  return start(dir, store)
}

function snapshotOf(profile: StartedProfile, instanceId: string) {
  return profile.harness.instances.snapshots({ kind: 'device' }).then((all) => all.find((entry) => entry.instanceId === instanceId)!)
}

async function bindTurn(profile: StartedProfile, instanceId: string, llmProvider: string) {
  const resolved = profile.harness.resolveStored({ instanceId, llmProvider, model: 'default' }, { purpose: 'turn', allowDisabled: true })
  return profile.harness.bind(resolved, { mode: 'default' })
}

function setStored(store: ProfileStore, instanceId: string, patch: Record<string, unknown>): void {
  const instances = store.instances as Record<string, { config?: Record<string, unknown> }>
  instances[instanceId] = { ...instances[instanceId]!, config: { ...instances[instanceId]!.config, ...patch } }
}

describe('provider instance configuration', () => {
  it('a restart while signed out: no sign-in check runs, nothing is listed, nothing is admitted', async () => {
    const dir = home()
    const bin = executable(join(dir, 'bin'), 'claude')
    const store = profileStore()
    setStored(store, 'claude', { binaryPath: bin })
    const profile = start(dir, store)
    await profile.harness.instances.signOut('claude')
    const next = restart(dir, store)
    await next.harness.instances.recheck('claude')
    const claude = await snapshotOf(next, 'claude')
    expect(claude.auth).toMatchObject({ state: 'signed_out', message: 'Signed out in Mousse. Your Claude Code sign-in on this computer is unchanged.' })
    expect(next.claudeAuth).not.toHaveBeenCalled()
    expect(next.harness.listedLlmProviders({ kind: 'device' }).some((entry) => entry.instanceId === 'claude')).toBe(false)
    expect(next.harness.isConfigured('claude')).toBe(false)
    await expect(bindTurn(next, 'claude', 'claude-subscription')).rejects.toMatchObject({ code: 'signed_out' })
  })

  it('a change, then the thread\'s session let go, then a restart: the instance keeps the launch settings', async () => {
    const dir = home()
    writeVendor(dir, 'claude', { loginPolicy: 'cli' })
    const store = profileStore()
    const profile = start(dir, store)
    await profile.harness.instances.configure('claude', { args: ['--verbose'], env: { A: '1' } })
    saveClaudeSession(claudeSubscriptionDir(dir), 't', { sessionId: 'kept', cwd: dir })
    profile.claude.forgetConversation('t')
    expect(savedClaudeSession(claudeSubscriptionDir(dir), 't')).toBeUndefined()
    const next = restart(dir, store)
    expect(next.harness.launchFor('claude')).toEqual({ args: ['--verbose'], env: { A: '1' } })
  })

  it('a path entered at sign-in lands in the instance config', async () => {
    const dir = home()
    const bin = executable(join(dir, 'bin'), 'claude')
    writeVendor(dir, 'claude', { loginPolicy: 'cli' })
    const store = profileStore()
    const profile = start(dir, store)
    const session = new LoginSession('login')
    session.on('event', (event: { type: string }) => {
      if (event.type === 'prompt') session.respond({ sessionId: session.sessionId, kind: 'prompt', value: bin })
    })
    await expect(profile.claude.login(session, dir)).resolves.toMatchObject({ success: true })
    expect(storedConfig(store, 'claude')).toMatchObject({ binaryPath: bin })
    expect(readVendor(dir, 'claude').binaryPath).toBeUndefined()
  })

  it('keeps a configuration saved while the sign-out awaits the runtime', async () => {
    const dir = home()
    writeVendor(dir, 'codex', {})
    const store = profileStore()
    const profile = start(dir, store)
    let release!: () => void
    vi.spyOn(profile.codex, 'logout').mockImplementation(() => new Promise<void>((resolve) => { release = resolve }))
    const signOut = profile.harness.instances.signOut('codex')
    await profile.harness.instances.configure('codex', { env: { NEW_VALUE: 'keep' } })
    release()
    await signOut
    expect(storedConfig(store, 'codex')).toMatchObject({ env: { NEW_VALUE: 'keep' }, signedOutInMousse: true })
    expect(readVendor(dir, 'codex')).toEqual({})
    const next = restart(dir, store)
    expect(next.harness.signedOutInMousse('codex')).toBe(true)
  })
})

describe('an added Claude instance: one service per settings file', () => {
  function addedProfile() {
    const dir = home()
    const questions = new UserQuestionService()
    const services: ClaudeSubscriptionProviderService[] = []
    let stored: Record<string, { driver: string; enabled: boolean; config?: Record<string, unknown> }> = {
      'claude:work': { driver: 'claude', enabled: true, config: { home: 'private', signedOutInMousse: false } }
    }
    const map = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances as typeof stored } } })
    const harness = createHarnessGateway({
      profileHome: dir,
      installationHome: dir,
      instanceMap: map,
      questions,
      latest: { get: () => undefined, refresh: async () => false } as never,
      shellPath: async () => ({ entries: [], source: 'failed' }),
      drivers: [claudeCodeDriver({
        createService: (_context, options) => {
          const service = new ClaudeSubscriptionProviderService(dir, questions, {
            ...options,
            live: false,
            runAuth: async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
            query: () => { throw new Error('no query in this test') }
          })
          services.push(service)
          return service
        }
      })]
    })
    cleanups.push(() => {
      harness.stop()
      for (const service of services) service.stop()
      questions.shutdown()
    })
    return { dir, harness, services, stored: () => stored }
  }

  it('an executable path entered at sign-in saves the path and the sign-in goes on', async () => {
    const { dir, harness, services, stored } = addedProfile()
    const bin = executable(dir, 'claude-test')
    const session = new LoginSession('added-login')
    session.on('event', (event: { type: string }) => {
      if (event.type === 'prompt') session.respond({ sessionId: session.sessionId, kind: 'prompt', value: bin })
    })
    await harness.instances.snapshots({ kind: 'device' })
    const result = await services[0]!.login(session, dir)
    expect(stored()['claude:work']!.config!.binaryPath).toBe(bin)
    expect({ result, aborted: session.abort.signal.aborted }).toMatchObject({ result: { success: true }, aborted: false })
    // The rebuilt runtime kept the same service, which now runs the new path.
    expect(services).toHaveLength(1)
    expect(harness.launchFor('claude:work')).toEqual({ binaryPath: bin })
  })

  it('a sign-in that ends after a home change clears the instance sign-out', async () => {
    const { harness, services, stored } = addedProfile()
    // No Claude Code is installed here: its own logout cannot run (reported), the flag holds all the same.
    await expect(harness.instances.signOut('claude:work')).rejects.toThrow(/not found/)
    const done = new Promise<void>((resolve) => {
      const off = harness.instances.subscribe((event) => {
        if (event.type === 'operation' && (event.data.phase === 'completed' || event.data.phase === 'failed')) {
          off()
          resolve()
        }
      })
    })
    // The sign-in runs on the first service; the home changes before it ends.
    vi.spyOn(services[0]!, 'login').mockImplementation(async (session) => {
      await harness.instances.configure('claude:work', { home: 'default' })
      harness.instances.snapshots({ kind: 'device' }).catch(() => {})
      return { success: true, sessionId: session.sessionId }
    })
    await harness.instances.signIn('claude:work')
    await done
    expect(services).toHaveLength(2)
    expect(stored()['claude:work']!.config).toMatchObject({ signedOutInMousse: false })
  })

  it('a new home gets its own service, and the old one never writes the file again', async () => {
    const { dir, harness, services } = addedProfile()
    const settings = join(instanceStateDir(dir, 'claude:work'), 'settings.json')
    await harness.instances.snapshots({ kind: 'device' })
    expect(services).toHaveLength(1)
    await harness.instances.configure('claude:work', { args: ['--x'] })
    expect(services).toHaveLength(1)
    await harness.instances.configure('claude:work', { home: 'default' })
    harness.instances.snapshots({ kind: 'device' }).catch(() => {})
    expect(services).toHaveLength(2)
    const current = services[1] as unknown as { save(): void }
    current.save()
    const written = readFileSync(settings, 'utf8')
    // The old service cannot overwrite runtime state after its replacement saves.
    services[0]!.forgetConversation('any')
    ;(services[0] as unknown as { save(): void }).save()
    expect(readFileSync(settings, 'utf8')).toBe(written)
  })
})

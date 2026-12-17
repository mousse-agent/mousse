import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatGptAuth } from '../../src/mms/harness/chatgpt/chatgptAuth'
import { ChatGptTokenBroker } from '../../src/mms/harness/vendors/codex/broker'
import type { CodexInstallation } from '../../src/mms/harness/vendors/codex/installation'
import { createManagedCodexRuntime } from '../../src/mms/harness/vendors/codex/managedRuntime'
import { codexDriver } from '../../src/mms/harness/drivers/codex'
import { piProviderIdOf } from '../../src/shared/providerInstances'
import type { Harness } from '../../src/mms/harness/gateway'
import { HarnessScopeStore } from '../../src/mms/harness/scope'
import { LoginSession } from '../../src/mms/providers/LoginSession'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import { type InstanceSnapshot } from '../../src/shared/harness/status'
import { FakeIssuer, guardNetwork, plainCodec } from './chatgpt/fakeIssuer'
import { signIn } from './chatgpt/signInFlow'
import { cleanupProfiles, FIXTURE, intermediateProfile, read } from './openAiCodexFixture'

/**
 * `pi:openai-codex` after PR 3 (PR 3 §5, retired in PR 4 §11): the PR 2 profile of
 * `fixtures/pr2-openai-codex/` no longer chats and carries a persistent Move prompt; the move is explicit,
 * onto a Codex that is installed and signed in (a fresh sign-in, no credential copied), and drops the
 * old sign-in with it. Only fakes: a fake ChatGPT sign-in service, a fake install, a replayed pi loop.
 */

guardNetwork()
const device = { kind: 'device' } as const
const alice = { subject: 'alice', email: 'a@example.com' }
const MANAGED = 'codex:managed'

let issuer: FakeIssuer
let broker: ChatGptTokenBroker
const homes: string[] = []
beforeEach(async () => {
  issuer = await new FakeIssuer().start()
  issuer.onModels = () => ({ status: 200, body: { models: [{ slug: read('thread.json').modelOverride.model, visibility: 'list' }] } })
  broker = new ChatGptTokenBroker()
})
afterEach(async () => {
  await cleanupProfiles()
  await broker.close()
  await issuer.stop()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** An agent entry that is installed (a fake install) and signs in with ChatGPT (the fake service). */
function managedCodex(own?: unknown) {
  const holder: { auth?: ChatGptAuth } = {}
  const installation = {
    // Any executable file: the version comes from the install record, so it never runs.
    installed: () => ({ path: process.execPath, version: '0.162.1' }),
    verify: async () => undefined,
    acquire: () => () => {},
    unsupportedMessage: () => undefined,
    installing: () => false,
    kept: () => undefined,
    cancel: () => false
  } as unknown as CodexInstallation
  const driver = codexDriver({
    builtIn: () => {
      if (!own) throw new Error('the user’s own Codex is not part of this profile')
      return own as never
    },
    managed: (context) =>
      createManagedCodexRuntime(context, {
        installation,
        broker,
        auth: (options) => (holder.auth = new ChatGptAuth({ ...options, endpoints: issuer.endpoints, codec: plainCodec }))
      })
  })
  return { driver, holder }
}

/** The user's own Codex, signed in (a stub of its service: no CLI, no `~/.codex`). */
function ownCodex() {
  const models = [{ id: read('thread.json').modelOverride.model as string, label: 'Own model' }]
  return {
    configured: () => true,
    configuredProvider: () => undefined,
    llmProvider: () => ({ id: 'codex', label: 'Codex', models }),
    models: () => models,
    modelsRefreshedAt: () => undefined,
    vendorMirror: () => ({ fields: [], read: () => 'unreadable' as const, write: () => {} }),
    validateLaunch: () => {},
    launchChanged: () => {},
    status: async () => ({ state: 'connected' }),
    account: () => ({ label: 'ChatGPT Pro', subject: 'chatgpt:me@example.com' }),
    forgetConversation: () => {}
  }
}

interface ProfileOptions {
  /** One credentials object shared by profiles (the pi-ai credentials are installation-wide). */
  sharedAuth?: Record<string, unknown>
  /** Adds the user's own Codex (`codex`) as a second target. */
  withOwnCodex?: boolean
  /** Whether another profile still uses the entry (the profile host's answer). */
  otherProfilesUse?: (instanceId: string) => boolean
  /** Makes the credentials' `logout` fail. */
  logoutFails?: boolean
  /** Makes the settings' default rewrite fail (after the move is saved). */
  rewriteFails?: boolean
}

async function profile(options: ProfileOptions = {}) {
  const { driver, holder } = managedCodex(options.withOwnCodex ? ownCodex() : undefined)
  let deviceDefault: Record<string, unknown> = read('defaults.json').provider
  const made = await intermediateProfile({
    extraInstances: {
      [MANAGED]: { driver: 'codex', enabled: true, config: { setup: 'managed', home: 'private' } },
      ...(options.withOwnCodex ? { codex: { driver: 'codex', enabled: true } } : {})
    },
    drivers: [driver],
    credentials: (own) => {
      const auth = options.sharedAuth ?? own
      return {
        has: (providerId: string) => providerId in auth,
        logout: async (providerId: string) => {
          if (options.logoutFails) throw new Error('the credential file is locked')
          delete auth[providerId]
        },
        getProviderDisplayName: () => 'ChatGPT',
        getConfiguredProviders: () => ('openai-codex' in auth ? [{ id: 'openai-codex', label: 'ChatGPT', authType: 'oauth' as const, source: 'stored' }] : [])
      }
    },
    gateway: {
      ...(options.otherProfilesUse ? { otherProfilesUse: options.otherProfilesUse } : {}),
      // The profile's settings: the device default names the old entry, and the move rewrites it.
      defaults: {
        rewrite: (from, to) => {
          if (options.rewriteFails) throw new Error('Mousse could not save the settings')
          if (deviceDefault.instanceId !== from) return []
          deviceDefault = { instanceId: to.instanceId, llmProvider: to.llmProvider, model: to.model({ model: deviceDefault.model as string }).model }
          return ['Default model']
        }
      }
    }
  })
  new HarnessScopeStore(made.profileHome).setDefaultSelection('project-1', { instanceId: 'pi:openai-codex', model: read('thread.json').modelOverride.model })
  return { ...made, holder, deviceDefault: () => deviceDefault }
}

const snapshotOf = async (harness: Harness, instanceId: string): Promise<InstanceSnapshot> => {
  const found = (await harness.instances.snapshots(device)).find((entry) => entry.instanceId === instanceId)
  if (!found) throw new Error(`no snapshot for ${instanceId}`)
  return found
}

/** Signs the managed entry in with ChatGPT (the fake service) and waits for its models. */
async function signManagedIn(made: Awaited<ReturnType<typeof profile>>) {
  // The runtime (and its sign-in) is built when the entry is first read.
  await made.harness.instances.snapshots(device)
  await vi.waitFor(() => {
    if (!made.holder.auth) throw new Error('the entry has no sign-in yet')
  })
  await signIn(issuer, made.holder.auth!, alice)
  await made.harness.instances.recheck(MANAGED)
  await vi.waitFor(() => {
    if (!made.harness.catalog.models(MANAGED, device).length) throw new Error('models not listed yet')
  })
}

/** What `resolveStored` throws for the pinned selection, if anything. */
function pinnedRefusal(harness: Harness): unknown {
  try {
    harness.resolveStored(read('thread.json').modelOverride, { purpose: 'turn' })
  } catch (error) {
    return error
  }
  return undefined
}

describe('openai-codex after the PR 3 release', () => {
  it('the login options lack the openai-codex sign-in, and its credential keeps working', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-pr3-auth-'))
    homes.push(home)
    cpSync(FIXTURE, home, { recursive: true })
    const auth = new ProviderAuthService(join(home, 'auth.json'))
    expect(auth.has('openai-codex')).toBe(true)
    expect(auth.getLoginOptions('oauth').map((option) => option.id)).not.toContain('openai-codex')
    expect(auth.getLoginOptions().filter((option) => option.id === 'openai-codex')).toEqual([])
    // A sign-in that is asked for anyway is refused, and what is saved stays.
    expect(await auth.runOAuthLogin(new LoginSession('retired'), 'openai-codex')).toMatchObject({ success: false })
    expect(auth.has('openai-codex')).toBe(true)
    auth.stop()
  })

  it('a move onto a Codex that is not signed in changes nothing', async () => {
    const made = await profile()
    const { harness, auth, stored, deviceDefault } = made
    const before = JSON.stringify(stored())
    await expect(harness.instances.move('pi:openai-codex', MANAGED)).rejects.toMatchObject({ code: 'signed_out' })
    expect(JSON.stringify(stored())).toBe(before)
    expect(auth['openai-codex']).toBeDefined()
    expect(deviceDefault()).toEqual(read('defaults.json').provider)
    expect(new HarnessScopeStore(made.profileHome).project('project-1')?.defaultSelection).toMatchObject({ instanceId: 'pi:openai-codex' })
    // The pinned thread is still on the old entry, which runs nothing.
    expect(pinnedRefusal(harness)).toMatchObject({ code: 'provider_retired', message: 'ChatGPT was retired by a Mousse update. Move it to Codex in Settings → Providers to keep chatting. Your chats stay.' })
  })

  it('a move whose save fails changes nothing: the old sign-in stays and the entry still works', async () => {
    const made = await profile()
    await signManagedIn(made)
    const real = made.instanceMap.setEntry.bind(made.instanceMap)
    const failing = vi.spyOn(made.instanceMap, 'setEntry').mockImplementation((instanceId, entry) => {
      if ((entry.config as { movedTo?: string } | undefined)?.movedTo) throw new Error('Mousse could not save the provider instances')
      return real(instanceId, entry)
    })
    await expect(made.harness.instances.move('pi:openai-codex', MANAGED)).rejects.toThrow('could not save')
    expect(made.auth['openai-codex']).toBeDefined()
    expect(made.deviceDefault()).toEqual(read('defaults.json').provider)
    expect(new HarnessScopeStore(made.profileHome).project('project-1')?.defaultSelection).toMatchObject({ instanceId: 'pi:openai-codex' })
    const snapshot = await snapshotOf(made.harness, 'pi:openai-codex')
    expect(snapshot).toMatchObject({ enabled: { device: true }, auth: { state: 'signed_in' }, nextStep: { action: 'move' } })
    expect(snapshot.config?.movedTo).toBeUndefined()
    expect(pinnedRefusal(made.harness)).toMatchObject({ code: 'provider_retired' })
    // Once the disk is back, Move goes through.
    failing.mockRestore()
    expect(await made.harness.instances.move('pi:openai-codex', MANAGED)).toMatchObject({ oldSignIn: 'removed' })
    expect(made.auth['openai-codex']).toBeUndefined()
  })

  it('a move whose old sign-in cannot be deleted stands, says so, and leaves a stale credential nothing uses', async () => {
    const made = await profile({ logoutFails: true })
    await signManagedIn(made)
    const result = await made.harness.instances.move('pi:openai-codex', MANAGED)
    expect(result).toMatchObject({ from: 'pi:openai-codex', to: MANAGED, oldSignIn: 'remains' })
    expect(made.stored()['pi:openai-codex']).toMatchObject({ enabled: false, config: { movedTo: MANAGED } })
    expect(made.deviceDefault()).toMatchObject({ instanceId: MANAGED })
    expect(made.harness.resolveStored(read('thread.json').modelOverride, { purpose: 'turn' })).toMatchObject({ instanceId: MANAGED, movedFrom: 'pi:openai-codex' })
    expect(made.auth['openai-codex']).toBeDefined()
    await expect(made.harness.instances.move('pi:openai-codex', MANAGED)).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('already moved') })
  })

  it('a default rewrite that fails after the move is saved leaves the entry moved, keeps the old sign-in, and chats follow the move', async () => {
    const made = await profile({ rewriteFails: true })
    await signManagedIn(made)
    await expect(made.harness.instances.move('pi:openai-codex', MANAGED)).rejects.toThrow('could not save the settings')
    expect(made.stored()['pi:openai-codex']).toMatchObject({ enabled: false, config: { movedTo: MANAGED } })
    // The credential is only deleted by a move that went through; the stale one is harmless.
    expect(made.auth['openai-codex']).toBeDefined()
    expect(made.harness.resolveStored(read('thread.json').modelOverride, { purpose: 'turn' })).toMatchObject({ instanceId: MANAGED, movedFrom: 'pi:openai-codex' })
    await expect(made.harness.instances.move('pi:openai-codex', MANAGED)).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('already moved') })
  })

  it("the old sign-in is shared by the device's profiles: it is deleted only when no other profile still uses it", async () => {
    const shared: Record<string, unknown> = { ...read('auth.json') }
    const profiles: Record<string, Awaited<ReturnType<typeof profile>>> = {}
    const usedBy = (other: string) => (instanceId: string) => {
      const entry = profiles[other]?.instanceMap.list()[instanceId]
      return entry !== undefined && !(entry.config as { movedTo?: string } | undefined)?.movedTo
    }
    profiles.a = await profile({ sharedAuth: shared, otherProfilesUse: usedBy('b') })
    profiles.b = await profile({ sharedAuth: shared, otherProfilesUse: usedBy('a') })
    await signManagedIn(profiles.a)
    await signManagedIn(profiles.b)

    // A moves while B's entry is unmoved: the credential stays and B keeps chatting.
    expect(await profiles.a.harness.instances.move('pi:openai-codex', MANAGED)).toMatchObject({ oldSignIn: 'kept_shared' })
    expect(shared['openai-codex']).toBeDefined()
    expect(await snapshotOf(profiles.b.harness, 'pi:openai-codex')).toMatchObject({ auth: { state: 'signed_in' }, nextStep: { action: 'move' } })
    expect(pinnedRefusal(profiles.b.harness)).toMatchObject({ code: 'provider_retired' })
    expect(profiles.a.stored()['pi:openai-codex']).toMatchObject({ enabled: false, config: { movedTo: MANAGED } })

    // B is the last profile to move: now nothing uses the sign-in, and it is deleted.
    expect(await profiles.b.harness.instances.move('pi:openai-codex', MANAGED)).toMatchObject({ oldSignIn: 'removed' })
    expect(shared['openai-codex']).toBeUndefined()
  })

  it('two moves of one entry never run together: the second is refused and both defaults and chats follow the first', async () => {
    const made = await profile({ withOwnCodex: true })
    await signManagedIn(made)
    const settled = await Promise.allSettled([made.harness.instances.move('pi:openai-codex', MANAGED), made.harness.instances.move('pi:openai-codex', 'codex')])
    expect(settled.map((entry) => entry.status)).toEqual(['fulfilled', 'rejected'])
    expect((settled[1] as PromiseRejectedResult).reason).toMatchObject({ code: 'unsupported', message: expect.stringContaining('already being moved') })
    expect(made.stored()['pi:openai-codex']).toMatchObject({ config: { movedTo: MANAGED } })
    expect(made.deviceDefault()).toMatchObject({ instanceId: MANAGED })
    expect(made.harness.resolveStored(read('thread.json').modelOverride, { purpose: 'turn' })).toMatchObject({ instanceId: MANAGED })
  })

  it('the PR 2 build still reads the profile after the move: both entries, the old one off with its target', async () => {
    const made = await profile()
    await signManagedIn(made)
    await made.harness.instances.move('pi:openai-codex', MANAGED)
    // A fresh decoder over the stored map (the PR 2 reader, restarted on the moved state).
    const { ProviderInstanceService } = await import('../../src/mms/harness/instanceMap')
    const reread = new ProviderInstanceService({ store: { read: () => ({ instances: made.stored(), seedVersion: 1 }), write: () => {} } })
    const entries = reread.list()
    expect(entries['pi:openai-codex']).toMatchObject({ driver: 'pi', enabled: false, config: { movedTo: MANAGED } })
    expect(entries[MANAGED]).toMatchObject({ driver: 'codex', enabled: true })
    expect(piProviderIdOf('pi:openai-codex')).toBe('openai-codex')
  })
})

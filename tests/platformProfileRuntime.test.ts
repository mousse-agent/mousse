import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { createProfileSecretAdapter, writeProfileSecret } from '../src/mms/profiles/secrets'
import { MmsProtocolServer, LocalMmsClient } from '../src/mms/protocol'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('production profile runtime composition', () => {
  it('does not let a new profile resolve installation environment secrets', () => {
    const root = mkdtempSync(join(tmpdir(), 'mousse-profile-secrets-'))
    roots.push(root)
    const profileRoot = join(root, 'profiles', 'bob')
    const previous = process.env.MOUSSE_TEST_PROFILE_SECRET
    process.env.MOUSSE_TEST_PROFILE_SECRET = 'installation-secret'
    try {
      writeProfileSecret(profileRoot, 'profile-secret', 'profile-value')
      const adapter = createProfileSecretAdapter({ profileRoot, inheritProcessEnv: false })
      expect(adapter.resolveEnv('$MOUSSE_TEST_PROFILE_SECRET')).toBe('')
      expect(adapter.resolveSecretRef('profile-secret')).toBe('profile-value')
    } finally {
      if (previous === undefined) delete process.env.MOUSSE_TEST_PROFILE_SECRET
      else process.env.MOUSSE_TEST_PROFILE_SECRET = previous
    }
  })

  it('routes live personal events only to their bound profile and freezes admitted request ownership', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mousse-profile-events-'))
    roots.push(root)
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const main = await MousseMainService.create({ homeDir: home, repoRoot: root, requireOwnership: false })
    const host = main.getInstallationHost()!
    const defaultId = host.getDefaultProfileId()
    const bob = host.manager.create({ displayName: 'Bob', slug: 'bob' })
    const bobServices = await main.getProfileServices(bob.id)
    let entered!: () => void
    let release!: () => void
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve })
    const releasePromise = new Promise<void>((resolve) => { release = resolve })
    main.domains.register({
      method: 'fixture.profileDelay',
      scope: 'profile',
      validate: () => ({}),
      handle: async (ctx, _params, binding) => {
        entered()
        await releasePromise
        return { serviceProfileId: ctx.mms.profileId, admittedProfileId: binding?.profileId }
      }
    })
    const ownerToken = 'fixture-owner-token'
    const server = new MmsProtocolServer({ mms: main, ownerToken })
    const endpoint = await server.start()
    const makeClient = () => new LocalMmsClient({
      homeDir: home,
      endpoint,
      ownerToken,
      requestedCapabilities: ['profiles-v1']
    })
    const aliceClient = makeClient()
    const bobClient = makeClient()
    const aliceEvents: Array<{ type: string; sequence: number; profileId?: string; data?: unknown }> = []
    const bobEvents: Array<{ type: string; sequence: number; profileId?: string; data?: unknown }> = []
    try {
      await Promise.all([aliceClient.connect(), bobClient.connect()])
      await aliceClient.request('profiles.bind', { profile: defaultId })
      await bobClient.request('profiles.bind', { profile: bob.id })
      aliceClient.onEvent((event) => aliceEvents.push(event))
      bobClient.onEvent((event) => bobEvents.push(event))
      await Promise.all([aliceClient.subscribe(0), bobClient.subscribe(0)])

      main.orchestrator.emit('thread-message', { threadId: 'same-thread', message: { content: 'alice-private' } })
      bobServices.orchestrator.emit('thread-message', { threadId: 'same-thread', message: { content: 'bob-private' } })
      main.questions.emit('pending', { requestId: 'alice-question', threadId: 'same-thread', questions: [{ prompt: 'alice?' }] })
      bobServices.questions.emit('pending', { requestId: 'bob-question', threadId: 'same-thread', questions: [{ prompt: 'bob?' }] })
      main.ptyManager.emit('data', { ptyId: 'alice-pty', data: 'alice-pty-private', sequence: 1, threadId: 'same-thread', agentId: 'a' })
      bobServices.ptyManager.emit('data', { ptyId: 'bob-pty', data: 'bob-pty-private', sequence: 1, threadId: 'same-thread', agentId: 'b' })
      await vi.waitFor(() => {
        expect(aliceEvents.filter((event) => ['thread.message', 'questions.pending', 'pty.data'].includes(event.type))).toHaveLength(3)
        expect(bobEvents.filter((event) => ['thread.message', 'questions.pending', 'pty.data'].includes(event.type))).toHaveLength(3)
      })
      expect(JSON.stringify(aliceEvents)).toContain('alice-private')
      expect(JSON.stringify(aliceEvents)).not.toContain('bob-private')
      expect(JSON.stringify(bobEvents)).toContain('bob-private')
      expect(JSON.stringify(bobEvents)).not.toContain('alice-private')
      expect(aliceEvents.every((event) => !event.profileId || event.profileId === defaultId)).toBe(true)
      expect(bobEvents.every((event) => !event.profileId || event.profileId === bob.id)).toBe(true)
      expect(aliceClient.requiresResnapshot).toBe(false)
      expect(bobClient.requiresResnapshot).toBe(false)
      for (const events of [aliceEvents, bobEvents]) {
        const sequences = events.map((event) => event.sequence)
        expect(sequences.every((sequence, index) => index === 0 || sequence === sequences[index - 1] + 1)).toBe(true)
      }

      const admitted = aliceClient.request<{ serviceProfileId: string; admittedProfileId: string }>('fixture.profileDelay')
      await enteredPromise
      await aliceClient.request('profiles.bind', { profile: bob.id })
      release()
      await expect(admitted).resolves.toEqual({ serviceProfileId: defaultId, admittedProfileId: defaultId })
    } finally {
      release()
      await Promise.allSettled([aliceClient.close(), bobClient.close()])
      await server.stop()
      await main.stop()
    }
  })
})

it.each(['old delete','failed write'] as const)('automation keys clear leftover authority after %s but refuse an existing bound value', async cause=>{
  const {resolveSecretBinding}=await import('../src/mms/secrets/secretBinding')
  const {OldMetaReader}=await import('./secrets/oldMetaReader')
  const root=mkdtempSync(join(tmpdir(),'mousse-leftover-key-')); roots.push(root)
  const main=await MousseMainService.create({homeDir:root,repoRoot:root,headless:true,requireOwnership:false})
  try {
    const vault=main.secretVault, home=main.getProfileHomeDir()
    const binding=resolveSecretBinding({service:'github'})
    if(cause==='old delete') {
      vault.store('KEY','old-private-fixture',{threadId:'bot',keep:'saved',binding})
      expect(()=>main.automationKeys.set('KEY','new-private-fixture')).toThrow(/bound/)
      new OldMetaReader({profileRoot:home,threadAlive:()=>true}).delete('KEY')
    } else {
      mkdirSync(join(home,'secrets'),{recursive:true})
      writeFileSync(join(home,'secrets/refs.json'),'{')
      expect(()=>vault.store('KEY','old-private-fixture',{threadId:'bot',keep:'saved',binding})).toThrow()
      writeFileSync(join(home,'secrets/refs.json'),'{}')
    }
    main.automationKeys.set('KEY','new-private-fixture')
    expect(vault.bindingFor('KEY')).toBeUndefined()
    expect(main.automationKeys.list()).toContain('KEY')
    expect(main.integrationContext.secrets.resolveEnv('${secret:KEY}')).toBe('new-private-fixture')
  } finally {await main.stop()}
})

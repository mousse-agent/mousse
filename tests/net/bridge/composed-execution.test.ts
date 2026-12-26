import { afterEach, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, realpath, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MousseMainService } from '../../../src/mms/MousseMainService'
import { allow } from '../../access/modes'
import { ProviderAuthService } from '../../../src/mms/providers/ProviderAuthService'
import { Harness } from '../../../src/mms/harness/gateway'
import { newId } from '../../../src/shared/net'
import { fixtureGitAsync as git } from '../../support/fixtureGit'
import { testHarness } from '../../../src/mms/run/testkit/harness'
import { piAdapter } from '../../run/phase6Fixture'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})
async function fixture(cloudflare = false, preflight?: (address: string) => Promise<void>) {
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  vi.spyOn(Harness.prototype, 'oneShot').mockResolvedValue({ text: 'Owned native fixture' })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new Error('External HTTP is forbidden in this deterministic qualification')
  })
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-composed-execution-'))),
    repo = join(root, 'repo')
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  await mkdir(repo)
  await git(repo, ['init', '--template='])
  await writeFile(join(repo, 'base.txt'), 'base')
  await git(repo, ['add', '.'])
  await git(repo, [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@localhost',
    'commit',
    '-m',
    'base'
  ])
  const target = await MousseMainService.create({
    homeDir: join(root, 'target'),
    repoRoot: repo,
    headless: true,
  })
  cleanup.push(() => target.stop())
  await target.start()
  const caller = await MousseMainService.create({
    homeDir: join(root, 'caller'),
    repoRoot: repo,
    headless: true,
  })
  cleanup.push(() => caller.stop())
  await target.net.request('net.init', cloudflare ? {} : { listen: true })
  await target.net.request('net.protect', { passphrase: 'target-native-fixture' })
  if (cloudflare)
    await target.net.request('net.transport.configure', {
      id: 'cloudflared',
      enabled: true,
      settings: { mode: 'quick' }
    })
  if (preflight) for (const route of target.net.status().routes) await preflight(route.address)
  const invite = (await target.net.request('bridge.invite', {})) as { invite: string }
  await caller.net.request('bridge.join', { invite: invite.invite })
  await caller.net.request('net.protect', { passphrase: 'caller-native-fixture' })
  const node = target.net.runtime().identity.self()!.node
  allow(target.net.runtime().devices, caller.net.runtime().identity.self()!.node, 'full')
  await vi.waitFor(() => expect(caller.net.session(node).state()).toBe('open'), { timeout: 10_000 })
  const provider = target.providerAuth.models
    .getProviders()
    .find((p) =>
      target.providerAuth.models.getModels(p.id).some((m) => m.api === 'anthropic-messages')
    )!
  expect(provider).toBeDefined()
  const model = target.providerAuth.models
    .getModels(provider.id)
    .find((m) => m.api === 'anthropic-messages')!
  vi.spyOn(target.providerAuth, 'has').mockReturnValue(true)
  vi.spyOn(target.providerAuth.models, 'getAuth').mockResolvedValue({
    apiKey: 'deterministic-fixture-only'
  } as never)
  target.settings.set({ provider: { instanceId: `pi:${provider.id}`, llmProvider: provider.id, model: model.id } })
  return { root, repo, target, caller, node, provider, model }
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/**
 * Turns on `mms` run on a scripted pi adapter. Each provider step streams `text` and waits on its
 * gate (or the turn's abort); between two steps the turn takes a waiting steer, as a runtime with
 * native steering does. Returns the steps, with the steer each one carried.
 */
function steeringTurns(mms: MousseMainService, gates: Array<{ promise: Promise<void> }>, text: string): Array<{ steer?: string; signal: AbortSignal }> {
  const calls: Array<{ steer?: string; signal: AbortSignal }> = []
  const pi = piAdapter(() => text)
  pi.startTurn = async (input, sink, control, host) => {
    const step = async (steer?: string) => {
      const index = calls.length
      calls.push({ ...(steer ? { steer } : {}), signal: input.signal })
      sink.text({ phase: 'start', content: '', contentIndex: 0 })
      sink.text({ phase: 'delta', content: text, contentIndex: 0 })
      await Promise.race([gates[index].promise, new Promise<void>((done) => input.signal.addEventListener('abort', () => done(), { once: true }))])
    }
    // A steer is taken between the two steps (the boundary), read at once.
    let steer: string | undefined
    const unregister = control.delivery.register({
      offer: (batch, trigger) => {
        if (trigger !== 'boundary' || input.signal.aborted || steer !== undefined) return control.delivery.rejected(batch.token, { until: 'turn_end' })
        steer = batch.text
        control.delivery.consumed(batch.token)
      }
    })
    await step()
    if (!input.signal.aborted) await control.delivery.atBoundary()
    unregister()
    if (steer) await step(steer)
    if (!input.signal.aborted) host.context.headEntryIdAfterTurn(text)
    return { text, aborted: input.signal.aborted, modelName: 'Scripted', totalResponseTimeMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted', nativeMessages: [] }
  }
  mms.orchestrator.setHarness(testHarness({ adapters: [pi], profileHome: mms.getProfileHomeDir() }))
  return calls
}

it('steers and aborts the exact composed remote native run without cancelling a later local run', async () => {
  const f = await fixture(),
    thread = f.target.threads.createThread('Owned native turn'),
    ref = { nodeId: f.node, entityId: thread.id },
    id = newId('rpc')
  const gates = [deferred(), deferred(), deferred()],
    calls = steeringTurns(f.target, gates, 'native deterministic partial')
  const sending = f.caller.bridge.hub
    .send(ref, 'Original owned remote prompt', {
      id,
      idem: 'owned-native-send',
      deadlineMs: 15_000
    })
    .catch((error) => error)
  await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 5_000 })
  expect(await f.caller.bridge.hub.steer(ref, id, 'Keep the exact mid-turn steering text')).toEqual(
    { ok: true }
  )
  gates[0].resolve()
  await vi.waitFor(() => expect(calls).toHaveLength(2))
  expect(calls[1].steer).toBe('Keep the exact mid-turn steering text')
  expect(await f.caller.bridge.hub.abort(ref, id)).toEqual({ ok: true })
  expect(await sending).toMatchObject({ code: 'outcome_uncertain' })
  await vi.waitFor(() => {
    expect(calls[1].signal.aborted).toBe(true)
    expect(f.target.orchestrator.getOrCreateSession(thread.id).turnAdmitted).toBe(false)
  })
  gates[1].resolve()
  const local = new AbortController(),
    later = f.target.orchestrator.runRemoteTurn(
      thread.id,
      'Later local owned prompt',
      f.target.threads,
      { signal: local.signal }
    )
  await vi.waitFor(() => expect(calls).toHaveLength(3))
  expect(await f.caller.bridge.hub.abort(ref, id)).toEqual({ ok: false })
  expect(calls[2].signal.aborted).toBe(false)
  local.abort()
  await later
  gates[2].resolve()
  const durable = f.target.threads.loadThreadData(thread.id)
  expect(durable.messages.map((message) => message.content).join('\n')).toContain(
    'Original owned remote prompt'
  )
  expect(
    f.target.net
      .runtime()
      .db.database.prepare(
        "SELECT DISTINCT execution FROM net_rpc_aliases WHERE method='orchestrator.send'"
      )
      .all()
  ).toHaveLength(1)
}, 30_000)

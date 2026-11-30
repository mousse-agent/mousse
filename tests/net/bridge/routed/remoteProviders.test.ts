/**
 * Settings → Providers of another computer, over two real daemons linked by Bridge. A window of the caller reads and
 * changes the owner's provider entries through the routed rows; a pasted key is saved by the owner and kept nowhere
 * on the caller; the sign-ins it starts there report back to the caller's windows. No agent or sign-in really runs:
 * the owner's provider calls are stubbed where they would.
 */
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { InstanceSnapshot } from '../../../../src/shared/harness/status'
import type { ProviderOperationEvent } from '../../../../src/shared/harness/types'
import type { HarnessGatewayEvent } from '../../../../src/mms/harness/gateway'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import { cleanupAll, homeOf, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked()
}, 120_000)
afterAll(cleanupAll)
afterEach(() => {
  vi.restoreAllMocks()
})

const owner = () => t.owner.harness!
const snapshot = (instanceId: string, enabled = true) =>
  ({ instanceId, scope: { kind: 'device' }, enabled: { device: enabled, effective: enabled, setBy: 'device' } }) as unknown as InstanceSnapshot
/** An event of the owner's provider instances, as its gateway tells its listeners. */
const ownerEmits = (event: HarnessGatewayEvent) => (owner() as unknown as { emit(event: HarnessGatewayEvent): void }).emit(event)

/** What the caller's page reads with `providers.events`. */
const events = (after?: number, ack?: Record<string, number>) =>
  t.dispatch('providers.events', { node: t.node, ...(after === undefined ? {} : { after }), ...(ack ? { ack } : {}) }) as Promise<{ cursor: number; events: Array<Record<string, any>> }>

/** Every file under `folder`, as bytes. */
function filesUnder(folder: string): Array<{ path: string; bytes: Buffer }> {
  const found: Array<{ path: string; bytes: Buffer }> = []
  for (const name of readdirSync(folder)) {
    const path = join(folder, name)
    const stat = statSync(path, { throwIfNoEntry: false })
    if (stat?.isDirectory()) found.push(...filesUnder(path))
    else if (stat?.isFile()) found.push({ path, bytes: readFileSync(path) })
  }
  return found
}

describe("Settings → Providers of another computer", () => {
  it("reads the other computer's own list and turns its providers on or off there, not here", async () => {
    const listed = vi.spyOn(owner().instances, 'snapshots').mockResolvedValue([snapshot('claude')])
    const ownerSet = vi.spyOn(owner().instances, 'setEnabled').mockResolvedValue(snapshot('claude', false))
    const callerSet = vi.spyOn(t.caller.harness!.instances, 'setEnabled')

    const read = await t.dispatch('providers.snapshots', { node: t.node, scope: { kind: 'device' } })
    expect(read.snapshots.map((entry: InstanceSnapshot) => entry.instanceId)).toEqual(['claude'])
    expect(listed).toHaveBeenCalledWith({ kind: 'device' })

    const changed = await t.dispatch('providers.instances.setEnabled', { node: t.node, instanceId: 'claude', enabled: false })
    expect(changed.snapshot.enabled.device).toBe(false)
    expect(ownerSet).toHaveBeenCalledWith('claude', false)
    expect(callerSet).not.toHaveBeenCalled()
  }, 60_000)

  it('saves a pasted key on the other computer only; this computer keeps, logs and shows none of it', async () => {
    const key = `sk-routed-${randomUUID()}`
    const saved = vi.spyOn(owner().instances, 'setSecret').mockResolvedValue(snapshot('pi:openai'))
    const callerSaved = vi.spyOn(t.caller.harness!.instances, 'setSecret')
    const logged: unknown[][] = []
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args))
    const eventsBefore = t.events.length

    const reply = await t.dispatch('providers.instances.setSecret', { node: t.node, instanceId: 'pi:openai', value: key })

    expect(saved).toHaveBeenCalledWith('pi:openai', key)
    expect(callerSaved).not.toHaveBeenCalled()
    expect(JSON.stringify(reply)).not.toContain(key)
    expect(JSON.stringify(t.events.slice(eventsBefore))).not.toContain(key)
    expect(logged.map((args) => args.map((arg) => (arg instanceof Error ? arg.message : JSON.stringify(arg))).join(' ')).join('\n')).not.toContain(key)
    // Nothing on the caller's disk holds it: not its databases, journals, logs or settings.
    const keyBytes = Buffer.from(key)
    const holding = filesUnder(homeOf.get(t.caller)!).filter((file) => file.bytes.includes(keyBytes)).map((file) => file.path)
    expect(holding).toEqual([])
  }, 60_000)

  it('is refused, in one line, while the other computer does not let this one work there, and nothing changes there', async () => {
    const saved = vi.spyOn(owner().instances, 'setSecret').mockResolvedValue(snapshot('pi:openai'))
    const toggled = vi.spyOn(owner().instances, 'setEnabled').mockResolvedValue(snapshot('claude'))
    await t.owner.net.request('bridge.workOnThreads', { enabled: false })
    try {
      for (const call of [
        t.dispatch('providers.instances.setSecret', { node: t.node, instanceId: 'pi:openai', value: 'sk-never-sent' }),
        t.dispatch('providers.instances.setEnabled', { node: t.node, instanceId: 'claude', enabled: true }),
        t.dispatch('providers.snapshots', { node: t.node, scope: { kind: 'device' } })
      ]) {
        const refused = await t.refused(call)
        expect(refused.message).toBeTruthy()
        expect(refused.message).not.toMatch(/\n/)
      }
      expect(saved).not.toHaveBeenCalled()
      expect(toggled).not.toHaveBeenCalled()
    } finally {
      await t.owner.net.request('bridge.workOnThreads', { enabled: true })
    }
  }, 60_000)

  it("keeps a computer whose changes the owner turned off to reading the other computer's providers", async () => {
    vi.spyOn(owner().instances, 'snapshots').mockResolvedValue([snapshot('claude')])
    const saved = vi.spyOn(owner().instances, 'setSecret').mockResolvedValue(snapshot('pi:openai'))
    // Checking an entry again starts its agent there: a change, not a read.
    const rechecked = vi.spyOn(owner().instances, 'recheck').mockResolvedValue(snapshot('claude'))
    await t.owner.net.request('bridge.policy', { node: t.callerNode, work: false })
    try {
      expect((await t.dispatch('providers.snapshots', { node: t.node, scope: { kind: 'device' } })).snapshots).toHaveLength(1)
      await t.refused(t.dispatch('providers.instances.setSecret', { node: t.node, instanceId: 'pi:openai', value: 'sk-never-sent' }))
      await t.refused(t.dispatch('providers.instances.recheck', { node: t.node, instanceId: 'claude' }))
      expect(saved).not.toHaveBeenCalled()
      expect(rechecked).not.toHaveBeenCalled()
    } finally {
      await t.owner.net.request('bridge.policy', { node: t.callerNode, work: true })
    }
  }, 60_000)

  it("brings a sign-in it started there to this computer's page, prompts included, answers it there, and keeps none of it on disk or for later", async () => {
    const operationId = `op-${randomUUID()}`
    const state = randomUUID()
    const prompt: ProviderOperationEvent = {
      operationId,
      instanceId: 'codex',
      kind: 'sign_in',
      phase: 'prompt',
      prompt: { promptId: 'p1', type: 'auth_url', url: `https://auth.example/start?state=${state}`, usesCallbackServer: true, acceptsRedirectPaste: true }
    }
    const { cursor } = await events()
    // The owner's first event goes out before the call that started the sign-in has answered.
    vi.spyOn(owner().instances, 'signIn').mockImplementation(async () => {
      ownerEmits({ type: 'operation', data: prompt })
      return { operationId, instanceId: 'codex', kind: 'sign_in' }
    })
    const answered = vi.spyOn(owner().instances, 'respondSignIn').mockResolvedValue(true)

    const started = await t.dispatch('providers.instances.signIn', { node: t.node, instanceId: 'codex' })
    expect(started.operation.operationId).toBe(operationId)
    const first = await events(cursor)
    expect(first.events).toEqual([expect.objectContaining({ kind: 'operation', event: expect.objectContaining({ phase: 'prompt', prompt: expect.objectContaining({ url: prompt.prompt.url }) }) })])

    // The address the browser here ended on goes to the owner, which finishes the sign-in.
    const response = { promptId: 'p1', kind: 'redirect_url', value: 'http://localhost:1455/auth/callback?code=c' }
    expect((await t.dispatch('providers.instances.respondSignIn', { node: t.node, operationId, response })).ok).toBe(true)
    // As an answer from another computer, which the owner takes only for a sign-in started from one.
    expect(answered).toHaveBeenCalledWith(operationId, response, { remote: true })
    ownerEmits({ type: 'operation', data: { operationId, instanceId: 'codex', kind: 'sign_in', phase: 'completed' } })
    const second = await events(first.cursor)
    expect(second.events.map((entry) => entry.event?.phase)).toEqual(['completed'])

    // The page says it applied the end: nothing of it comes back, to that page or one that opens later.
    expect((await events(second.cursor, { [operationId]: second.events.at(-1)!.seq })).events).toEqual([])
    expect((await events(0)).events).toEqual([])
    expect((await events()).events).toEqual([])
    // The link with its state never reached either computer's disk: no stream, ledger or log holds it.
    for (const home of [homeOf.get(t.caller)!, homeOf.get(t.owner)!])
      expect(filesUnder(home).filter((file) => file.bytes.includes(Buffer.from(state))).map((file) => file.path)).toEqual([])
    // Nor did it travel as an event this computer keeps for its windows.
    expect(JSON.stringify(t.events)).not.toContain(state)
  }, 60_000)

  it('starts a sign-in there as one from another computer, which a window there never does', async () => {
    const signIn = vi.spyOn(owner().instances, 'signIn').mockImplementation(async (instanceId) => ({ operationId: `op-${randomUUID()}`, instanceId, kind: 'sign_in' }))
    await t.dispatch('providers.instances.signIn', { node: t.node, instanceId: 'codex' })
    expect(signIn).toHaveBeenLastCalledWith('codex', undefined, { remote: true })
    // A window of that computer: the person is there.
    const here = { mms: t.owner, connection: { ...t.connection('owner-window'), binding: { profileId: t.owner.profileId, epoch: 1 } }, globalSequence: () => 0 }
    await dispatchMethod(here, 'providers.instances.signIn', { instanceId: 'codex' })
    expect(signIn.mock.calls.at(-1)).toEqual(['codex', undefined])
  }, 60_000)

  it("gives a page whose first read came after a sign-in's first step that step, and only once", async () => {
    const operationId = `op-late-${randomUUID()}`
    vi.spyOn(owner().instances, 'signIn').mockImplementation(async () => {
      ownerEmits({ type: 'operation', data: { operationId, instanceId: 'codex', kind: 'sign_in', phase: 'prompt', prompt: { promptId: 'p1', type: 'device_code', userCode: 'CODE-1', verificationUri: 'https://auth.example/device' } } })
      return { operationId, instanceId: 'codex', kind: 'sign_in' }
    })
    // The page's first read failed, or had not answered, when Sign in was pressed.
    await t.dispatch('providers.instances.signIn', { node: t.node, instanceId: 'codex' })
    const first = await events()
    const mine = (reply: { events: Array<Record<string, any>> }) => reply.events.filter((entry) => entry.event?.operationId === operationId)
    expect(mine(first)).toEqual([expect.objectContaining({ kind: 'operation', event: expect.objectContaining({ phase: 'prompt', prompt: expect.objectContaining({ userCode: 'CODE-1' }) }) })])
    expect(mine(await events(first.cursor))).toEqual([])
    ownerEmits({ type: 'operation', data: { operationId, instanceId: 'codex', kind: 'sign_in', phase: 'completed' } })
    const ended = await events(first.cursor)
    expect(mine(ended).map((entry) => entry.event.phase)).toEqual(['completed'])
    // A cursor past it is not enough: the end stays until the window that started it says it applied it.
    expect(mine(await events(ended.cursor))).toEqual([])
    expect(mine(await events()).map((entry) => entry.event.phase)).toEqual(['completed'])
    await events(ended.cursor, { [operationId]: mine(ended)[0].seq })
    expect(mine(await events())).toEqual([])
  }, 60_000)

  it("loses no sign-in outcome to a reply that never arrived or another window's first read, and keeps none of its links once the outcome went out", async () => {
    const operationId = `op-lost-${randomUUID()}`
    const state = randomUUID()
    vi.spyOn(owner().instances, 'signIn').mockResolvedValue({ operationId, instanceId: 'codex', kind: 'sign_in' })
    const { cursor } = await events()
    await t.dispatch('providers.instances.signIn', { node: t.node, instanceId: 'codex' })
    ownerEmits({ type: 'operation', data: { operationId, instanceId: 'codex', kind: 'sign_in', phase: 'prompt', prompt: { promptId: 'p1', type: 'auth_url', url: `https://auth.example/start?state=${state}`, usesCallbackServer: false } } })
    ownerEmits({ type: 'operation', data: { operationId, instanceId: 'codex', kind: 'sign_in', phase: 'failed', error: { code: 'signed_out', message: 'Sign-in timed out.' } } })
    const mine = (reply: { events: Array<Record<string, any>> }) => reply.events.filter((entry) => entry.event?.operationId === operationId).map((entry) => entry.event.phase)
    // The link went as soon as the sign-in ended. Another window of this computer opens the page: its first read sees
    // the end, of an operation it did not start, and takes nothing away.
    const other = await events()
    expect(mine(other)).toEqual(['failed'])
    expect(JSON.stringify(other)).not.toContain(state)
    // The window that started it reads; that reply is lost, so it asks again from the same cursor.
    expect(mine(await events(cursor))).toEqual(['failed'])
    const again = await events(cursor)
    expect(mine(again)).toEqual(['failed'])
    // Only its acknowledgement removes the end.
    const seq = again.events.find((entry) => entry.event?.operationId === operationId)!.seq
    expect(mine(await events(again.cursor, { [operationId]: seq }))).toEqual([])
    expect(mine(await events())).toEqual([])
  }, 60_000)

  it('keeps every step and the outcome of a sign-in for the window that started it, whatever another window of this computer reads first', async () => {
    const operationId = `op-windows-${randomUUID()}`
    const state = randomUUID()
    vi.spyOn(owner().instances, 'signIn').mockResolvedValue({ operationId, instanceId: 'codex', kind: 'sign_in' })
    const mine = (reply: { events: Array<Record<string, any>> }) => reply.events.filter((entry) => entry.event?.operationId === operationId)
    // Two windows of this computer show the other computer's page, each with its own cursor; window A signs in.
    const a0 = await events()
    const b0 = await events()
    await t.dispatch('providers.instances.signIn', { node: t.node, instanceId: 'codex' })
    ownerEmits({ type: 'operation', data: { operationId, instanceId: 'codex', kind: 'sign_in', phase: 'prompt', prompt: { promptId: 'p1', type: 'auth_url', url: `https://auth.example/start?state=${state}`, usesCallbackServer: false } } })
    // B reads first, and again past what it read: it does not apply A's sign-in, and its cursor takes nothing from A.
    const b1 = await events(b0.cursor)
    expect(mine(b1).map((entry) => entry.event.phase)).toEqual(['prompt'])
    await events(b1.cursor)
    const a1 = await events(a0.cursor)
    expect(mine(a1)).toEqual([expect.objectContaining({ event: expect.objectContaining({ phase: 'prompt', prompt: expect.objectContaining({ url: expect.stringContaining(state) }) }) })])
    // The sign-in fails; B reads first again.
    ownerEmits({ type: 'operation', data: { operationId, instanceId: 'codex', kind: 'sign_in', phase: 'failed', error: { code: 'signed_out', message: 'Sign-in timed out.' } } })
    const b2 = await events(b1.cursor)
    expect(mine(b2).map((entry) => entry.event.phase)).toEqual(['failed'])
    await events(b2.cursor)
    const a2 = await events(a1.cursor, { [operationId]: mine(a1)[0].seq })
    expect(mine(a2).map((entry) => entry.event.phase)).toEqual(['failed'])
    // A applied the end: gone for every window, and the link went with the end.
    await events(a2.cursor, { [operationId]: mine(a2)[0].seq })
    const after = await events()
    expect(mine(after)).toEqual([])
    expect(JSON.stringify(after)).not.toContain(state)
  }, 60_000)

  it("never answers or cancels an operation it did not start there, and never hears of one", async () => {
    const operationId = `op-owner-${randomUUID()}`
    const answered = vi.spyOn(owner().instances, 'respondSignIn').mockResolvedValue(true)
    const cancelled = vi.spyOn(owner().instances, 'cancelInstall').mockResolvedValue(true)
    // A person at the owner signs in there: its prompt stays with the owner's windows.
    ownerEmits({ type: 'operation', data: { operationId, instanceId: 'claude', kind: 'sign_in', phase: 'prompt', prompt: { promptId: 'q', type: 'input', secret: true, message: 'Code' } } })
    const answer = await t.refused(t.dispatch('providers.instances.respondSignIn', { node: t.node, operationId, response: { promptId: 'q', kind: 'input', value: 'guess' } }))
    expect(answer.code).toBe('not_found')
    const cancel = await t.refused(t.dispatch('providers.instances.cancelInstall', { node: t.node, operationId }))
    expect(cancel.code).toBe('not_found')
    expect(answered).not.toHaveBeenCalled()
    expect(cancelled).not.toHaveBeenCalled()
    expect(JSON.stringify(await events(0))).not.toContain(operationId)
  }, 60_000)

  it("changes what an agent runs with there only while that computer lets this one use its terminal", async () => {
    const configured = vi.spyOn(owner().instances, 'configure').mockResolvedValue(snapshot('claude'))
    const added = vi.spyOn(owner().instances, 'addInstance').mockResolvedValue({ snapshot: snapshot('acp:x') } as never)
    // Its name, telemetry and the like need no more than working there.
    await t.dispatch('providers.instances.configure', { node: t.node, instanceId: 'claude', patch: { displayName: 'Work' } })
    expect(configured).toHaveBeenCalledTimes(1)
    // A program, arguments or variables run a command of this computer's choosing there.
    await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: false })
    for (const [method, params] of [
      ['providers.instances.configure', { instanceId: 'claude', patch: { binaryPath: '/bin/sh' } }],
      ['providers.instances.configure', { instanceId: 'claude', patch: { args: ['-c', 'echo'] } }],
      ['providers.instances.configure', { instanceId: 'claude', patch: { env: { NODE_OPTIONS: '--require x' } } }],
      ['providers.instances.add', { driver: 'acp', config: { displayName: 'Mine', binaryPath: '/bin/sh' } }]
    ] as const) {
      const refused = await t.refused(t.dispatch(method, { node: t.node, ...params }))
      expect(refused.message).toMatch(/terminal/)
    }
    expect(configured).toHaveBeenCalledTimes(1)
    expect(added).not.toHaveBeenCalled()
    await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: true })
    try {
      await t.dispatch('providers.instances.configure', { node: t.node, instanceId: 'claude', patch: { binaryPath: '/bin/sh' } })
      expect(configured).toHaveBeenLastCalledWith('claude', { binaryPath: '/bin/sh' })
    } finally {
      await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: false })
    }
  }, 60_000)

  it('chooses or installs the program an agent runs there only while that computer lets this one use its terminal', async () => {
    const configured = vi.spyOn(owner().instances, 'configure').mockResolvedValue(snapshot('acp:reg'))
    const added = vi.spyOn(owner().instances, 'addInstance').mockResolvedValue({ snapshot: snapshot('acp:reg') } as never)
    const operation = (instanceId: string) => ({ operationId: `op-${randomUUID()}`, instanceId, kind: 'install' as const })
    const installed = vi.spyOn(owner().instances, 'install').mockImplementation(async (instanceId) => operation(instanceId))
    const updated = vi.spyOn(owner().instances, 'update').mockImplementation(async (instanceId) => operation(instanceId))
    const uninstalled = vi.spyOn(owner().instances, 'removeInstall').mockResolvedValue({ removed: true } as never)
    // The owner's entries: an ACP registry agent, one with a program of its own, and Claude Code as found.
    const stored: Record<string, Record<string, unknown>> = {
      'acp:reg': { source: { kind: 'registry', agentId: 'some-agent', version: '1.0.0', distribution: 'binary' } },
      'claude:own': { binaryPath: '/opt/tools/claude' },
      claude: {}
    }
    const realGet = t.owner.providerInstances.get.bind(t.owner.providerInstances)
    vi.spyOn(t.owner.providerInstances, 'get').mockImplementation((id) => (id in stored ? { driver: 'acp', enabled: true, config: stored[id] } : realGet(id)))
    const source = { kind: 'registry', agentId: 'some-agent', version: '1.0.0', distribution: 'binary' }
    const choices = [
      ['providers.instances.add', { driver: 'acp', config: { displayName: 'Some agent', source } }],
      ['providers.instances.configure', { instanceId: 'acp:reg', patch: { source } }],
      ['providers.instances.add', { driver: 'codex', config: { displayName: 'Codex 2', setup: 'existing' } }],
      ['providers.instances.configure', { instanceId: 'claude', patch: { useOlderSettings: true } }],
      // The user's own home runs the agent on the PATH there, not the copy Mousse installed.
      ['providers.instances.configure', { instanceId: 'grok', patch: { home: 'default' } }],
      ['providers.instances.install', { instanceId: 'acp:reg' }],
      ['providers.instances.update', { instanceId: 'acp:reg' }],
      ['providers.instances.install', { instanceId: 'claude:own' }],
      // Without its downloaded copy, the entry runs whatever program of that name is on the PATH there.
      ['providers.instances.removeInstall', { instanceId: 'opencode' }]
    ] as const
    await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: false })
    for (const [method, params] of choices) {
      const refused = await t.refused(t.dispatch(method, { node: t.node, ...params }))
      expect(refused.message, method).toMatch(/terminal/)
    }
    expect(added).not.toHaveBeenCalled()
    expect(configured).not.toHaveBeenCalled()
    expect(installed).not.toHaveBeenCalled()
    expect(updated).not.toHaveBeenCalled()
    expect(uninstalled).not.toHaveBeenCalled()
    // An agent Mousse finds or installs itself is not this computer's choice of program, and neither is a further entry
    // in a home of Mousse's or with Codex downloaded by Mousse (what "add another" asks for).
    await t.dispatch('providers.instances.install', { node: t.node, instanceId: 'claude' })
    expect(installed).toHaveBeenCalledWith('claude')
    await t.dispatch('providers.instances.add', { node: t.node, driver: 'claude', config: { displayName: 'Claude Code 2', home: 'private' } })
    await t.dispatch('providers.instances.add', { node: t.node, driver: 'codex', config: { displayName: 'Codex 2', setup: 'managed' } })
    expect(added).toHaveBeenCalledTimes(2)
    added.mockClear()

    await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: true })
    try {
      for (const [method, params] of choices) await t.dispatch(method, { node: t.node, ...params })
      expect(added).toHaveBeenCalledTimes(2)
      expect(configured).toHaveBeenCalledTimes(3)
      expect(installed).toHaveBeenCalledWith('acp:reg')
      expect(installed).toHaveBeenCalledWith('claude:own')
      expect(updated).toHaveBeenCalledWith('acp:reg')
      expect(uninstalled).toHaveBeenCalledWith('opencode', { force: false })
    } finally {
      await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: false })
    }
  }, 60_000)

  it('never gives a computer without terminal access the values of launch variables or arguments, in any reply', async () => {
    const secret = `sk-env-${randomUUID()}`
    const token = `tok-${randomUUID()}`
    const configured = (instanceId: string) =>
      ({ ...snapshot(instanceId), config: { home: 'default', args: ['--token', token], env: { OPENAI_API_KEY: secret, LOG_LEVEL: 'debug' } } }) as unknown as InstanceSnapshot
    vi.spyOn(owner().instances, 'snapshots').mockResolvedValue([configured('claude')])
    vi.spyOn(owner().instances, 'configure').mockResolvedValue(configured('claude'))
    vi.spyOn(owner().instances, 'setEnabled').mockResolvedValue(configured('claude'))
    vi.spyOn(owner().instances, 'recheck').mockResolvedValue(configured('claude'))
    vi.spyOn(owner().instances, 'addInstance').mockResolvedValue({ snapshot: configured('claude:new') } as never)
    vi.spyOn(owner().instances, 'refreshAllModels').mockResolvedValue([{ instanceId: 'claude', outcome: 'refreshed', snapshot: configured('claude') }] as never)
    const { cursor } = await events()
    const replies = [
      await t.dispatch('providers.snapshots', { node: t.node, scope: { kind: 'device' } }),
      await t.dispatch('providers.instances.configure', { node: t.node, instanceId: 'claude', patch: { displayName: 'Work' } }),
      await t.dispatch('providers.instances.setEnabled', { node: t.node, instanceId: 'claude', enabled: true }),
      await t.dispatch('providers.instances.recheck', { node: t.node, instanceId: 'claude' }),
      await t.dispatch('providers.instances.add', { node: t.node, driver: 'claude', config: { displayName: 'New' } }),
      await t.dispatch('providers.instances.refreshAllModels', { node: t.node })
    ]
    // A change there reaches this computer as a notice only.
    ownerEmits({ type: 'snapshots', data: { scope: { kind: 'device' }, snapshots: [configured('claude')] } })
    const notices = await events(cursor)
    expect(notices.events.map((entry) => entry.kind)).toEqual(['changed'])
    const seen = JSON.stringify([replies, notices])
    expect(seen).not.toContain(secret)
    expect(seen).not.toContain(token)
    // The names stay, so the page can say which variables are set.
    expect(replies[0].snapshots[0].config).toMatchObject({ env: { OPENAI_API_KEY: '', LOG_LEVEL: '' }, args: [], launchHidden: true })

    // With terminal access there, the values are as shown on that computer.
    await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: true })
    try {
      const open = await t.dispatch('providers.snapshots', { node: t.node, scope: { kind: 'device' } })
      expect(open.snapshots[0].config.env.OPENAI_API_KEY).toBe(secret)
      expect(open.snapshots[0].config.launchHidden).toBeUndefined()
    } finally {
      await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: false })
    }
  }, 60_000)

  it("keeps no launch value in a change's reply, which the owner may answer again after terminal access is gone", async () => {
    const secret = `sk-ledger-${randomUUID()}`
    const configured = { ...snapshot('claude'), config: { home: 'default', args: [], env: { OPENAI_API_KEY: secret } } } as unknown as InstanceSnapshot
    vi.spyOn(owner().instances, 'configure').mockResolvedValue(configured)
    vi.spyOn(owner().instances, 'snapshots').mockResolvedValue([configured])
    await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: true })
    let reply: any
    try {
      // With terminal access the list shows the value, read each time; the change's reply does not.
      expect((await t.dispatch('providers.snapshots', { node: t.node, scope: { kind: 'device' } })).snapshots[0].config.env.OPENAI_API_KEY).toBe(secret)
      reply = await t.dispatch('providers.instances.configure', { node: t.node, instanceId: 'claude', patch: { displayName: 'Work' } })
    } finally {
      await t.owner.net.request('bridge.policy', { node: t.callerNode, terminal: false })
    }
    expect(reply.snapshot.config).toMatchObject({ env: { OPENAI_API_KEY: '' }, launchHidden: true })
    // What a retry after the revoke is answered with comes from the owner's request ledger: it never held the value.
    const holding = filesUnder(homeOf.get(t.owner)!).filter((file) => file.bytes.includes(Buffer.from(secret))).map((file) => file.path)
    expect(holding).toEqual([])
  }, 60_000)

  it("tells this computer's windows when the other computer's providers change, so its page reads them again", async () => {
    vi.spyOn(owner().instances, 'snapshots').mockResolvedValue([snapshot('claude')])
    // This computer is on the page (it read the list), then two changes happen there.
    await t.dispatch('providers.snapshots', { node: t.node, scope: { kind: 'device' } })
    const { cursor } = await events()
    ownerEmits({ type: 'snapshots', data: { scope: { kind: 'device' }, snapshots: [snapshot('claude', false)] } })
    ownerEmits({ type: 'snapshots', data: { scope: { kind: 'device' }, snapshots: [snapshot('claude', true)] } })
    // One notice only: the list itself is read again with the routed read.
    const read = await events(cursor)
    expect(read.events).toEqual([{ seq: expect.any(Number), kind: 'changed' }])
    expect((await events(read.cursor)).events).toEqual([])
  }, 60_000)

  it("reads a Codex entry's model provider from the other computer's own config.toml without its key, and agrees to it there", async () => {
    const offer = { table: 'mine', name: 'Mine', baseUrl: 'https://llm.example.com/v1', host: 'llm.example.com', keyMasked: '•••• 9z8y' }
    const running = { kind: 'custom' as const, table: 'mine', name: 'Mine', host: 'llm.example.com', keyMasked: '•••• 9z8y' }
    const read = vi.spyOn(owner().instances, 'modelRoute').mockReturnValue({ kind: 'chatgpt', offer })
    const agreed = vi.spyOn(owner().instances, 'setModelRoute').mockResolvedValue(running)
    const callerRead = vi.spyOn(t.caller.harness!.instances, 'modelRoute')

    const shown = await t.dispatch('providers.instances.modelRoute', { node: t.node, instanceId: 'codex' })
    expect(read).toHaveBeenCalledWith('codex')
    expect(callerRead).not.toHaveBeenCalled()
    expect(shown.route).toEqual({ kind: 'chatgpt', offer: { table: 'mine', name: 'Mine', baseUrl: offer.baseUrl, host: 'llm.example.com' } })

    const route = { table: 'mine', baseUrl: offer.baseUrl }
    const changed = await t.dispatch('providers.instances.setModelRoute', { node: t.node, instanceId: 'codex', route })
    expect(agreed).toHaveBeenCalledWith({ instanceId: 'codex', route })
    expect(changed.route).toEqual({ kind: 'custom', table: 'mine', name: 'Mine', host: 'llm.example.com' })
    // Not a single character of the key, masked or not, crosses to this computer.
    expect(JSON.stringify([shown, changed])).not.toContain('9z8y')
  }, 60_000)

  it("lets a computer the other one keeps to viewing read a Codex entry's model provider there, never agree to one", async () => {
    vi.spyOn(owner().instances, 'modelRoute').mockReturnValue({ kind: 'chatgpt' })
    const agreed = vi.spyOn(owner().instances, 'setModelRoute').mockResolvedValue({ kind: 'chatgpt' })
    await t.owner.net.request('bridge.policy', { node: t.callerNode, work: false })
    try {
      expect((await t.dispatch('providers.instances.modelRoute', { node: t.node, instanceId: 'codex' })).route).toEqual({ kind: 'chatgpt' })
      await t.refused(t.dispatch('providers.instances.setModelRoute', { node: t.node, instanceId: 'codex', route: null }))
      expect(agreed).not.toHaveBeenCalled()
    } finally {
      await t.owner.net.request('bridge.policy', { node: t.callerNode, work: true })
    }
  }, 60_000)

  it("says to update Mousse on a computer too old to read its own Codex provider for this one, and asks it nothing", async () => {
    const client = t.client()
    const realVersions = client.versions.bind(client)
    vi.spyOn(client, 'versions').mockImplementation(async (node, session) => {
      const { 'providers.instances.modelRoute': _read, 'providers.instances.setModelRoute': _agree, ...older } = await realVersions(node, session)
      return older
    })
    const read = vi.spyOn(owner().instances, 'modelRoute')
    const agreed = vi.spyOn(owner().instances, 'setModelRoute')
    for (const call of [
      t.dispatch('providers.instances.modelRoute', { node: t.node, instanceId: 'codex' }),
      t.dispatch('providers.instances.setModelRoute', { node: t.node, instanceId: 'codex', route: null })
    ]) {
      const refusal = await t.refused(call)
      expect(refusal.code).toBe('computer_outdated')
      expect(refusal.message).toMatch(/^Update Mousse on .+ to do this\.$/)
    }
    expect(read).not.toHaveBeenCalled()
    expect(agreed).not.toHaveBeenCalled()
  }, 60_000)

  it('names the config.toml each Codex setup would read on the other computer, asked of that computer', async () => {
    const file = { path: '/home/owner/.mousse/harness/codex_codex-2/home/config.toml', shared: false }
    const asked = vi.spyOn(owner().instances, 'addPreview').mockReturnValue({ settingsFile: file })
    const config = { displayName: 'Codex', setup: 'managed' }
    const reply = await t.dispatch('providers.instances.addPreview', { node: t.node, driver: 'codex', config })
    expect(asked).toHaveBeenCalledWith({ driver: 'codex', config })
    expect(reply).toEqual({ settingsFile: file })
  }, 60_000)
})

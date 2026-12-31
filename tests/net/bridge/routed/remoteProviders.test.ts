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

  it('is refused, in one line, while this computer is Off there, and nothing changes there', async () => {
    const saved = vi.spyOn(owner().instances, 'setSecret').mockResolvedValue(snapshot('pi:openai'))
    const toggled = vi.spyOn(owner().instances, 'setEnabled').mockResolvedValue(snapshot('claude'))
    t.may('off')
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
      t.may('full')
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
    // That computer may also say at any moment that its providers changed.
    const mine = (reply: { events: Array<Record<string, any>> }) => reply.events.filter((entry) => entry.event?.operationId === operationId)
    // The owner's first event goes out before the call that started the sign-in has answered.
    vi.spyOn(owner().instances, 'signIn').mockImplementation(async () => {
      ownerEmits({ type: 'operation', data: prompt })
      return { operationId, instanceId: 'codex', kind: 'sign_in' }
    })
    const answered = vi.spyOn(owner().instances, 'respondSignIn').mockResolvedValue(true)

    const started = await t.dispatch('providers.instances.signIn', { node: t.node, instanceId: 'codex' })
    expect(started.operation.operationId).toBe(operationId)
    const first = await events(cursor)
    expect(mine(first)).toEqual([expect.objectContaining({ kind: 'operation', event: expect.objectContaining({ phase: 'prompt', prompt: expect.objectContaining({ url: prompt.prompt.url }) }) })])

    // The address the browser here ended on goes to the owner, which finishes the sign-in.
    const response = { promptId: 'p1', kind: 'redirect_url', value: 'http://localhost:1455/auth/callback?code=c' }
    expect((await t.dispatch('providers.instances.respondSignIn', { node: t.node, operationId, response })).ok).toBe(true)
    // As an answer from another computer, which the owner takes only for a sign-in started from one.
    expect(answered).toHaveBeenCalledWith(operationId, response, { remote: true })
    ownerEmits({ type: 'operation', data: { operationId, instanceId: 'codex', kind: 'sign_in', phase: 'completed' } })
    const second = await events(first.cursor)
    expect(mine(second).map((entry) => entry.event.phase)).toEqual(['completed'])

    // The page says it applied the end: nothing of it comes back, to that page or one that opens later.
    expect(mine(await events(second.cursor, { [operationId]: mine(second).at(-1)!.seq }))).toEqual([])
    expect(mine(await events(0))).toEqual([])
    expect(mine(await events())).toEqual([])
    // The link with its state never reached either computer's disk: no stream, ledger or log holds it.
    for (const home of [homeOf.get(t.caller)!, homeOf.get(t.owner)!])
      expect(filesUnder(home).filter((file) => file.bytes.includes(Buffer.from(state))).map((file) => file.path)).toEqual([])
    // Nor did it travel as an event this computer keeps for its windows.
    expect(JSON.stringify(t.events)).not.toContain(state)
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

  it("keeps no launch value in a change's reply, which the owner may answer again once this computer may do less", async () => {
    const secret = `sk-ledger-${randomUUID()}`
    const configured = { ...snapshot('claude'), config: { home: 'default', args: [], env: { OPENAI_API_KEY: secret } } } as unknown as InstanceSnapshot
    vi.spyOn(owner().instances, 'configure').mockResolvedValue(configured)
    vi.spyOn(owner().instances, 'snapshots').mockResolvedValue([configured])
    // The list shows the value, read each time; the change's reply does not.
    expect((await t.dispatch('providers.snapshots', { node: t.node, scope: { kind: 'device' } })).snapshots[0].config.env.OPENAI_API_KEY).toBe(secret)
    const reply = await t.dispatch('providers.instances.configure', { node: t.node, instanceId: 'claude', patch: { displayName: 'Work' } })
    expect(reply.snapshot.config).toMatchObject({ env: { OPENAI_API_KEY: '' }, launchHidden: true })
    // What a retry after that is answered with comes from the owner's request ledger: it never held the value.
    const holding = filesUnder(homeOf.get(t.owner)!).filter((file) => file.bytes.includes(Buffer.from(secret))).map((file) => file.path)
    expect(holding).toEqual([])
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

  describe('its speech providers', () => {
    // A provider without a list of models to read: nothing here goes to the internet.
    const GROQ = 'speech-groq'
    const connections = async () => (await t.dispatch('providers.speechConnections', { node: t.node })).connections as Array<Record<string, unknown>>
    const holding = (home: string, key: string) => filesUnder(home).filter((file) => file.bytes.includes(Buffer.from(key))).map((file) => file.path)

    it('connects, changes and disconnects one there; the key is saved on that computer only, and never comes back', async () => {
      const [first, second] = [`fixture-${randomUUID()}`, `fixture-${randomUUID()}`]
      const logged: unknown[][] = []
      for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args))
      const eventsBefore = t.events.length
      expect(await connections()).toEqual([])

      const replies = [await t.dispatch('providers.setSpeechKey', { node: t.node, providerId: GROQ, apiKey: first, replace: false })]
      const connected = await connections()
      expect(connected).toEqual([{ id: GROQ, label: 'Groq', use: 'both', own: true }])
      // A second Connect does not take the place of the key that is there.
      expect((await t.refused(t.dispatch('providers.setSpeechKey', { node: t.node, providerId: GROQ, apiKey: second, replace: false }))).code).toBe('speech_key_conflict')
      expect(holding(homeOf.get(t.owner)!, first).map((path) => path.split('/').at(-1))).toEqual(['speech-keys.json'])
      replies.push(await t.dispatch('providers.setSpeechKey', { node: t.node, providerId: GROQ, apiKey: second, replace: true }))
      // Only where that computer keeps its keys: its ledger, audit and logs hold neither.
      expect(holding(homeOf.get(t.owner)!, second).map((path) => path.split('/').at(-1))).toEqual(['speech-keys.json'])
      expect(holding(homeOf.get(t.owner)!, first)).toEqual([])
      for (const key of [first, second]) {
        expect(holding(homeOf.get(t.caller)!, key)).toEqual([])
        expect(JSON.stringify([replies, connected, t.events.slice(eventsBefore), logged.map((args) => args.map(String))])).not.toContain(key)
      }
      expect(t.caller.providerAuth.speechConnections([]).connections).toEqual([])

      await t.dispatch('providers.setSpeechKey', { node: t.node, providerId: GROQ, apiKey: null, replace: true })
      expect(await connections()).toEqual([])
      expect(holding(homeOf.get(t.owner)!, second)).toEqual([])
    }, 60_000)

    it('is refused while this computer has less than Full there, and nothing changes there', async () => {
      const saved = vi.spyOn(t.owner.providerAuth, 'setSpeechKey')
      const refreshed = vi.spyOn(t.owner.providerAuth, 'refreshSpeechModels')
      try {
        for (const level of ['off', 'read'] as const) {
          t.may(level)
          await t.refused(t.dispatch('providers.setSpeechKey', { node: t.node, providerId: GROQ, apiKey: 'fixture-refused', replace: false }))
          await t.refused(t.dispatch('providers.refreshSpeechModels', { node: t.node, providerId: 'speech-elevenlabs' }))
        }
        expect(saved).not.toHaveBeenCalled()
        expect(refreshed).not.toHaveBeenCalled()
      } finally {
        t.may('full')
      }
    }, 60_000)

    it('sends no key to a computer from before this, and says to update it', async () => {
      const client = t.client()
      const realVersions = client.versions.bind(client)
      vi.spyOn(client, 'versions').mockImplementation(async (node, session) => {
        const { 'providers.speechConnections': _read, 'providers.setSpeechKey': _save, 'providers.refreshSpeechModels': _refresh, ...older } = await realVersions(node, session)
        return older
      })
      const sent = vi.spyOn(t.session(), 'rpc')
      const key = `fixture-${randomUUID()}`
      for (const call of [
        t.dispatch('providers.speechConnections', { node: t.node }),
        t.dispatch('providers.setSpeechKey', { node: t.node, providerId: GROQ, apiKey: key, replace: false })
      ])
        expect((await t.refused(call)).code).toBe('computer_outdated')
      expect(JSON.stringify(sent.mock.calls.map(([method, params]) => [method, params]))).not.toContain(key)
      expect(sent.mock.calls.some(([method]) => String(method).includes('setSpeechKey'))).toBe(false)
      expect(holding(homeOf.get(t.owner)!, key)).toEqual([])
    }, 60_000)
  })
})

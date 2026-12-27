/**
 * The one gate (`mms/access/AccessGate.ts`): everything another computer can open here passes it, on both networks.
 * Two real daemons, and a walk through what the owner really serves: its registered methods, the engine host's table of
 * openings, the live views and the tunnels, with each mode. Off opens nothing but the handshake, Read-only only `READS`,
 * Full everything. Each refusal is the gate's own, so a stream or a method that skips the gate, or has no name there,
 * fails here.
 */
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { BridgeArtifacts } from '../../src/mms/bridge/artifacts'
import { botSendMethod } from '../../src/mms/bridge/remote/RemoteBots'
import type { RoutedStaging } from '../../src/mms/bridge/routed/staging'
import { newId, type NodeId, type RpcId, type StreamId } from '../../src/shared/net'
import { TUNNEL_KINDS } from '../../src/shared/net/tunnel'
import { VOICE_LEARNING_REMOTE_METHODS } from '../../src/shared/voiceLearning'
import type { Access, Level } from '../../src/shared/access'
import { AccessGate, type AccessCaller } from '../../src/mms/access/AccessGate'
import { HANDSHAKE as SHAKES, REACHABLE, READS, TUNNEL_NAMES, VIEW_NAMES } from '../../src/mms/access/reachable'
import type { MousseMainService } from '../../src/mms/MousseMainService'
import { OPENINGS } from '../../src/mms/netEngine/session/host'
import { Channel, ENGINE_LABELS, type EngineLabel } from '../../src/mms/netEngine/session/transport'
import { linkedOverOldNet } from '../net/bridge/routed/oldNetFixture'
import { cleanupAll, linked } from '../net/bridge/routed/routerFixture'

afterAll(cleanupAll)

/** What anybody may open, Off too: who each other is, what they may do here, and asking for more. */
const HANDSHAKE = ['net.info', 'bridge.access.mine']
/** What a connected device asks for by itself, whenever that falls: its exchange, opened again 100 ms after it ended, and its views. */
const BY_ITSELF: readonly string[] = [...HANDSHAKE, 'access.open', ...Object.values(VIEW_NAMES)]
const TRANSFER = ['ready', 'import', 'activate', 'ack', 'retirement'].map((step) => `authority.transfer.${step}`)

/** The names the owner's gate was asked for, and the ones it let through. */
function watchGate(owner: MousseMainService) {
  const { access } = owner.net.runtime()
  const asked = new Set<string>(),
    passed = new Set<string>()
  const real = access.gate.bind(access)
  const spy = vi.spyOn(access, 'gate').mockImplementation((caller, name, network) => {
    asked.add(name)
    const access = real(caller, name, network)
    passed.add(name)
    return access
  })
  return { asked, passed, stop: () => spy.mockRestore() }
}
const refusal = (work: Promise<unknown>) =>
  work.then(
    () => 'opened',
    (error: { code?: string; details?: { reason?: string } }) => error.details?.reason ?? error.code
  )

/** The gate's word for `name` over a network whose names are `offered`; undefined when it opens. */
function expected(name: string, level: Level, offered: ReadonlySet<string>): string | undefined {
  if (HANDSHAKE.includes(name) || TRANSFER.includes(name)) return offered.has(name) ? undefined : 'not_offered'
  if (!offered.has(name)) return 'not_offered'
  if (level === 'off') return 'off'
  return level === 'full' || READS.has(name) ? undefined : 'read_only'
}

describe('a device that is Off, over the engine', () => {
  let t: Awaited<ReturnType<typeof linked>>
  let input: StreamId, stage: string, theirs: { stream: StreamId; stage: string }
  const kept = newId('rpc')
  beforeAll(async () => {
    t = await linked()
    // What it made while it could: a change whose result is kept, and a request's artifact it may write and read.
    const thread = t.thread('Plan')
    await t.session().rpc('routed.threads.rename', { threadId: thread.id, name: 'Plan B' }, { id: kept, idem: 'rename', deadlineMs: 15_000 })
    const opened = (await t.session().rpc('bridge.artifacts.open', { forRpcId: newId('rpc'), forMethod: 'bridge.dispatch' }, { id: newId('rpc'), idem: 'open', deadlineMs: 15_000 })) as { id: StreamId }
    input = opened.id
    const send = (digit: string) => ({ send: `snd_${digit.repeat(32)}`, method: 'orchestrator.send', items: [{ size: 1, blob: `blb_${'0'.repeat(64)}` }] })
    const staged = (await t.session().rpc('routed.send.open', send('1'), { id: newId('rpc'), idem: 'send', deadlineMs: 15_000 })) as { result: { items: Array<{ stage: string }> } }
    stage = staged.result.items[0]!.stage
    // The same of another device: a request's artifact, and a file on its way to a bot.
    const { artifacts, staging } = t.owner.bridge as unknown as { artifacts: BridgeArtifacts; staging: RoutedStaging }
    const other = newId('node') as NodeId
    const self = t.owner.net.runtime().identity.self()!
    const made = (artifacts as unknown as { ensure(id: RpcId, method: object, peer: object): { id: StreamId } }).ensure(newId('rpc'), { method: 'bridge.dispatch', capability: 'write', mutating: true }, { node: other, user: self.user })
    const file = staging.openSend({ ...send('2'), method: botSendMethod('bot-0123456789ab') } as never, other) as { result: { items: Array<{ stage: string }> } }
    theirs = { stream: made.id, stage: file.result.items[0]!.stage }
    t.may('off')
  }, 120_000)

  /** Opens a stream with `header` and reads the first answer: why it was refused, or `opened`. */
  const open = (label: EngineLabel, header: { t: string } & Record<string, unknown>): Promise<string> =>
    new Promise((resolve) => {
      const channel = new Channel(t.session().connection.open(label))
      channel.onMessage((message) => {
        const said = message.header as { t: string; reason?: string; error?: { code: string; reason?: string } }
        resolve(said.t === 'tunnel.close' ? said.reason! : said.error ? (said.error.reason ?? said.error.code) : 'opened')
        channel.end()
      })
      channel.onEnd(() => resolve('ended'))
      // Twice: a stream refused at its first message opens nothing at its second.
      channel.send(header)
      channel.send(header)
    })

  it('calls nothing the owner registered but the handshake', async () => {
    const gate = watchGate(t.owner)
    const methods = t.owner.net.runtime().rpc.methods()
    expect(methods.length).toBeGreaterThan(300)
    const said = await Promise.all(
      methods.map(async (method) => [method, await refusal(t.session().rpc(method, {}, { id: newId('rpc'), idem: newId('rpc'), deadlineMs: 30_000 }))] as const)
    )
    gate.stop()
    expect(methods.filter((method) => !gate.asked.has(method))).toEqual([])
    expect([...gate.passed].sort()).toEqual([...HANDSHAKE].sort())
    for (const [method, why] of said)
      if (!HANDSHAKE.includes(method)) expect(why, method).toBe(REACHABLE.engine.has(method) ? 'off' : 'forbidden')
  }, 60_000)

  it('gets no saved result', async () => {
    const gate = watchGate(t.owner)
    expect(await refusal(t.session().rpcResult(kept, { deadlineMs: 15_000 }))).toBe('off')
    gate.stop()
    expect(gate.asked).toContain('routed.threads.rename')
  })

  /** What each first message opens, by hand: the name the gate must be asked for is what decides who may open it. */
  const openings = (): Array<[label: EngineLabel, first: { t: string } & Record<string, unknown>, name: string]> => {
    const call = { id: newId('rpc'), deadline: 15_000, params: {} }
    const saved = { id: kept, deadline: 15_000 }
    return [
      ['mousse.hello', { t: 'access.open' }, 'access.open'],
      ['mousse.hello', { t: 'access.state' }, 'access.state'],
      ['mousse.hello', { t: 'access.watch' }, 'access.watch'],
      ['mousse.hello', { t: 'pairback' }, 'pairback'],
      ['mousse.rpc', { t: 'call', ...call, method: 'routed.threads.list' }, 'routed.threads.list'],
      ['mousse.rpc', { t: 'cancel', ...saved }, 'routed.threads.rename'],
      ['mousse.rpc', { t: 'result.get', ...saved }, 'routed.threads.rename'],
      ['mousse.rpc', { t: 'browser.watch' }, 'routed.browser.view.stream'],
      ['mousse.botrpc', { t: 'call', ...call, method: 'bots.chat.list' }, 'bots.chat.list'],
      ['mousse.sub', { t: 'view', kind: 'lists' }, 'routed.view.lists'],
      ['mousse.sub', { t: 'view', kind: 'thread', threadId: 'thread-1' }, 'routed.view.thread'],
      ['mousse.sub', { t: 'view', kind: 'terminal', threadId: 'thread-1', ptyId: 'pty-1' }, 'routed.view.terminal'],
      ['mousse.botsub', { t: 'view', kind: 'bots' }, 'bots.view.bots'],
      ['mousse.botsub', { t: 'view', kind: 'bot', botId: 'bot-0123456789ab' }, 'bots.view.bot'],
      ['mousse.botview', { t: 'watch' }, 'bots.browser.stream'],
      ['mousse.blob', { t: 'get', stream: input, blob: 'b' }, 'bridge.dispatch'],
      ['mousse.blob', { t: 'reply' }, 'routed.page'],
      ['mousse.blob', { t: 'botFile' }, 'bots.chat.file'],
      ['mousse.put', { t: 'append', stream: input }, 'bridge.dispatch'],
      ['mousse.put', { t: 'blob.put', stream: input, blob: 'b', bytes: 1, sealed: false }, 'bridge.dispatch'],
      ['mousse.put', { t: 'stage.put', stage, offset: 0, bytes: 1 }, 'routed.send.open']
    ]
  }

  it('opens no stream but the access exchange, whatever its label and first message', async () => {
    const { bridge } = t.owner
    const served = [vi.spyOn(bridge, 'openView'), vi.spyOn(bridge, 'heldReply'), vi.spyOn(bridge, 'botFile'), vi.spyOn(bridge, 'stagedWrite'), vi.spyOn(bridge.botViews, 'attach'), vi.spyOn(bridge.threadViews, 'attach')]
    const listed = new Set(['mousse.botrpc cancel', 'mousse.botrpc result.get'])
    for (const [label, first, name] of openings()) {
      const what = `${label} ${first.t} ${name}`
      listed.add(`${label} ${first.t}`)
      const gate = watchGate(t.owner)
      const said = await open(label, first)
      gate.stop()
      expect([...gate.asked].filter((asked) => asked === name || !BY_ITSELF.includes(asked)), what).toEqual([name])
      if (label === 'mousse.hello') expect(gate.passed, what).toContain(name)
      else expect([said, gate.passed.has(name)], what).toEqual(['off', false])
    }
    // Nothing else opens: every first message the host takes is in the list above, and a new one fails here.
    expect([...listed].sort()).toEqual(Object.entries(OPENINGS).flatMap(([label, firsts]) => Object.keys(firsts!).map((first) => `${label} ${first}`)).sort())
    for (const label of ENGINE_LABELS) if (label !== 'mousse.tunnel') expect(await open(label, { t: 'something.new' }), label).toMatch(/^(bad_request|ended)$/)
    for (const spy of served) {
      expect(spy, spy.getMockName()).not.toHaveBeenCalled()
      spy.mockRestore()
    }
  }, 60_000)

  it('cannot tell what another device sent here from what is not there', async () => {
    const gone = { stream: newId('stream'), stage: stage.replace(/.$/, (last) => (last === '0' ? '1' : '0')) }
    for (const [label, first] of openings()) {
      const id = first.stream ? 'stream' : first.stage ? 'stage' : undefined
      if (!id) continue
      const gate = watchGate(t.owner)
      expect(await open(label, { ...first, [id]: theirs[id] }), first.t).toBe(await open(label, { ...first, [id]: gone[id] }))
      gate.stop()
      // Asked under one name for both: what the other device's is for is not told either.
      expect([...gate.asked].filter((name) => !BY_ITSELF.includes(name)), first.t).toHaveLength(1)
    }
  })

  it('opens no tunnel of any kind', async () => {
    for (const kind of TUNNEL_KINDS) {
      const gate = watchGate(t.owner)
      expect(await open('mousse.tunnel', { t: 'tunnel.open', tunnel: randomBytes(16).toString('hex'), kind, ...(kind === 'loopback' ? { port: 9 } : {}) }), kind).toBe('blocked')
      gate.stop()
      expect(gate.asked, kind).toContain(TUNNEL_NAMES[kind])
    }
  })

  it('is on the record: one row for each thing it was refused, and nothing for the ones after it', async () => {
    const { audit } = t.owner.net.runtime()
    const rows = () => audit.recent(1_000, [t.callerNode]).filter((row) => row.kind === 'refused' && row.method === 'git.log')
    const search = () => refusal(t.session().rpc('routed.git.log', {}, { id: newId('rpc'), deadlineMs: 15_000 }))
    await search()
    expect(rows()).toMatchObject([{ outcome: 'off' }])
    const first = rows()
    const calls = () => audit.reads(t.callerNode).reduce((sum, total) => sum + total.calls, 0)
    const before = calls()
    for (let asked = 0; asked < 5; asked++) await search()
    expect(rows()).toEqual(first)
    // It read nothing: a refusal is no read.
    expect(calls()).toBe(before)
  })
})

const SAMPLE = { threadId: 'thread-1', id: 'x' }
/** Every method the owner registered, asked by the caller: why each was refused, or `opened` when the gate let it by. */
async function askAll(owner: MousseMainService, rpc: (method: string, params: object) => Promise<unknown>): Promise<Map<string, string>> {
  const said = new Map<string, string>()
  const gate = watchGate(owner)
  const methods = owner.net.runtime().rpc.methods()
  expect(methods.length).toBeGreaterThan(300)
  // Fewer at once than a session takes.
  for (let at = 0; at < methods.length; at += 16)
    await Promise.all(methods.slice(at, at + 16).map(async (method) => {
      const why = await refusal(rpc(method, SAMPLE))
      said.set(method, gate.passed.has(method) ? 'opened' : String(why))
    }))
  gate.stop()
  expect(methods.filter((method) => !gate.asked.has(method))).toEqual([])
  return said
}

describe.each(['engine', 'net'] as const)('each mode, over the %s networking', (network) => {
  it('opens what it may and nothing else, of everything there is', async () => {
    const t = network === 'engine' ? await linked() : await linkedOverOldNet()
    const rpc = (method: string, params: object) =>
      (network === 'engine' ? t.caller.netEngine.client(t.node) : t.caller.net.session(t.node)).rpc(method, params as never, { id: newId('rpc'), idem: newId('rpc'), deadlineMs: 30_000 })
    const thread = t.thread('Plan')
    const kept = newId('rpc')
    const session = network === 'engine' ? t.caller.netEngine.client(t.node) : t.caller.net.session(t.node)
    await session.rpc('routed.threads.rename', { threadId: thread.id, name: 'Plan B' }, { id: kept, idem: 'rename', deadlineMs: 15_000 })
    // What the calls below would start or change is not this test's: with Full, only the gate is asked.
    const { access, devices } = t.owner.net.runtime()
    for (const level of ['full', 'read', 'off'] as const) {
      t.may(level)
      for (const method of t.owner.net.runtime().rpc.methods()) {
        let why: string | undefined
        try {
          access.check({ node: t.callerNode }, method, network)
        } catch (error) {
          why = (error as { why: string }).why
        }
        expect(why, `${level} ${method}`).toBe(expected(method, level, REACHABLE[network]))
      }
      if (level === 'full') continue
      // That only the other network has a name is not said to the other side.
      const shown = (why: string | undefined) => (why === 'not_offered' ? 'forbidden' : (why ?? 'opened'))
      const said = await askAll(t.owner, rpc)
      for (const [method, why] of said) expect(why, `${level} ${method}`).toBe(shown(expected(method, level, REACHABLE[network])))
      expect(await refusal(session.rpcResult(kept as RpcId, { deadlineMs: 15_000 })), level).toBe(level === 'off' ? 'off' : 'read_only')
    }
    // Nothing the other side said or did gave it or another device more, and its name for the thread is the one it gave with Full.
    expect(devices.nodes().map((node) => [node, devices.of(node).level])).toEqual([[t.callerNode, 'off']])
    expect(t.owner.threads.getThread(thread.id)?.name).toBe('Plan B')
  }, 180_000)
})

describe('a result kept here, over the older networking', () => {
  it('is never one of a read, and a large one is not downloaded by a device that is Off', async () => {
    const t = await linkedOverOldNet()
    const session = t.caller.net.session(t.node)
    const thread = t.thread('Plan B')
    // A read keeps nothing here to be asked for again: the same request reads anew.
    const read = newId('rpc')
    const names = async () => JSON.stringify(await session.rpc('threads.list', {}, { id: read, deadlineMs: 15_000 }))
    expect(await names()).toContain('Plan B')
    t.owner.threads.updateThreadMeta(thread.id, { name: 'Plan C' })
    expect(await names()).toContain('Plan C')
    expect(await refusal(session.rpcResult(read, { deadlineMs: 15_000 }))).toBe('outcome_uncertain')
    // The large result of a change of its own, which it may download; one kept for a read, by a build that did, it may not.
    const { artifacts } = t.owner.bridge
    const peer = t.owner.net.session(t.callerNode).peer
    const bytes = Buffer.from(JSON.stringify('the whole result'))
    const rpc = newId('rpc')
    const made = artifacts.preparePublication(bytes, 'application/json', { id: rpc, caller: peer } as never, 'threads.create')
    made.commit()
    const result = { kind: 'bridge.artifact.result.v1', descriptor: made.descriptor, artifact: made.ref, bytes: bytes.length }
    const download = () => t.caller.bridge.artifacts.resolveRouted(result, session as never, t.node, rpc, 'threads.create', undefined, false)
    const old = (artifacts as unknown as { ensure(id: RpcId, method: object, peer: object): { id: StreamId } }).ensure(newId('rpc'), { method: 'threads.list', capability: 'read' }, peer)
    expect([artifacts.canRead(made.ref.stream, peer), artifacts.canRead(old.id, peer)]).toEqual([true, false])
    expect(await download()).toBe('the whole result')

    t.may('off')
    // The download is refused, told to the record each time, and on it once.
    const { audit } = t.owner.net.runtime()
    const rows = () => audit.recent(1_000, [t.callerNode]).filter((row) => row.kind === 'refused' && row.method === 'threads.create').length
    const told = vi.spyOn(audit, 'refused')
    expect(await refusal(download())).toBe('forbidden')
    // `blob.get` itself, with nothing asked before it: this computer still expects that result.
    ;(t.caller.bridge.artifacts as unknown as { expected: Map<RpcId, object> }).expected.set(rpc, { method: 'threads.create', target: t.node })
    for (let asked = 0; asked < 2; asked++) expect(await refusal(session.getBlob(made.ref.stream, made.ref.blob))).toBe('forbidden')
    expect(told.mock.calls).toEqual(Array(3).fill([t.callerNode, 'threads.create', 'off']))
    expect(rows()).toBe(1)
  }, 120_000)
})

describe('what the gate decides', () => {
  const NODE = newId('node')
  const answers = (may: Partial<Access>, others: Record<string, Partial<Access>> = {}) => {
    const refused = vi.fn()
    const access = new AccessGate({ devices: { of: (node) => ({ level: 'full', projects: null, ...(node === NODE ? may : others[node]!) }) }, audit: { refused } })
    const ask = (name: string, network: 'net' | 'engine' = 'engine', startedFrom?: AccessCaller['startedFrom']): string => {
      try {
        access.check({ node: NODE, startedFrom }, name, network)
        return 'open'
      } catch (error) {
        return (error as { why: string }).why
      }
    }
    return { access, refused, ask }
  }

  it('lets a device with Full, and no other, see and change what devices may do and the ways to them, and read Voice Learning', () => {
    const names = [...REACHABLE.engine].filter((name) => /^routed\.(deviceAccess\.|devices\.way$)/.test(name) || (Object.values(VOICE_LEARNING_REMOTE_METHODS) as string[]).includes(name))
    expect(names).toContain('routed.devices.way')
    expect(names.length).toBeGreaterThan(8)
    for (const name of names) expect((['full', 'read', 'off'] as const).map((level) => answers({ level }).ask(name)), name).toEqual(['open', 'read_only', 'off'])
  })

  it('lets a call do what each device it came from may, at most', () => {
    const [FULL, READER, NOTHING] = [newId('node'), newId('node'), newId('node')]
    const { ask, access } = answers({}, { [FULL]: {}, [READER]: { level: 'read', projects: ['one', 'two'] }, [NOTHING]: { level: 'off' } })
    const said = (...from: Array<NodeId | undefined>) => [ask('routed.threads.list', 'engine', from), ask('routed.threads.rename', 'engine', from)]
    expect(said()).toEqual(['open', 'open'])
    expect(said(FULL)).toEqual(['open', 'open'])
    expect(said(READER)).toEqual(['open', 'started_from'])
    expect(said(FULL, READER)).toEqual(['open', 'started_from'])
    // Off, and one this computer doesn't know.
    expect(said(NOTHING)).toEqual(['started_from', 'started_from'])
    expect(said(FULL, undefined)).toEqual(['started_from', 'started_from'])
    // A reader's projects hold for it too: only those every one of them may read.
    expect(access.of({ node: NODE, startedFrom: [READER, FULL] })).toEqual({ level: 'read', projects: ['one', 'two'] })
    // Naming one with more never adds to what the calling device may do itself.
    const reader = answers({ level: 'read', projects: ['two', 'three'] }, { [FULL]: {}, [READER]: { level: 'read', projects: ['one', 'two'] } })
    expect(reader.ask('routed.threads.rename', 'engine', [FULL])).toBe('read_only')
    expect(reader.access.of({ node: NODE, startedFrom: [READER, FULL] })).toEqual({ level: 'read', projects: ['two'] })
  })

  it('counts a phone as this computer while it has Full here, and as the phone it is below that', () => {
    const may: Partial<Access> = { level: 'full' }
    const { access } = answers(may)
    const counts = () => [access.covers('local', NODE), access.sameStarter('local', NODE), access.namedFrom(NODE)]
    expect(counts()).toEqual([false, false, [NODE]])
    access.isPhone = (node) => node === NODE
    expect(counts()).toEqual([true, true, []])
    may.level = 'read'
    expect(counts()).toEqual([false, false, [NODE]])
  })

  it('names nothing twice, and nothing in a list that can\'t be opened', () => {
    const all = new Set([...REACHABLE.net, ...REACHABLE.engine])
    for (const list of [READS, SHAKES]) expect([...list].filter((name) => !all.has(name))).toEqual([])
    expect([...READS].filter((name) => SHAKES.has(name))).toEqual([])
    const { ask } = answers({})
    expect(ask('routed.nothing')).toBe('unknown')
    expect(ask('toString')).toBe('unknown')
    expect(ask('threads.list')).toBe('not_offered')
    expect(ask(VIEW_NAMES.lists, 'net')).toBe('not_offered')
  })

  it('logs what it refuses once asked to open it, under no name the other computer made up', () => {
    const { access, refused } = answers({ level: 'read' })
    expect(access.gate({ node: NODE }, 'routed.threads.list', 'engine')).toMatchObject({ level: 'read' })
    expect(refused).not.toHaveBeenCalled()
    expect(() => access.gate({ node: NODE }, 'routed.git.push', 'engine')).toThrow()
    expect(() => access.gate({ node: NODE }, 'made up', 'engine')).toThrow()
    expect(refused.mock.calls).toEqual([
      [NODE, 'git.push', 'read_only'],
      [NODE, 'unknown', 'unknown']
    ])
  })
})

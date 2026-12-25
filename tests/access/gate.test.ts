/**
 * The one gate (`mms/access/PersonAccess.ts`): everything another computer can open here passes it, on both networks.
 * Two real daemons, and a walk through what the owner really serves: its registered methods, the engine host's table of
 * openings, the live views and the tunnels, at each level. Off opens nothing but the handshake, a reader only `READS`,
 * and nobody but the owner changes people. Each refusal is the gate's own, so a stream or a method that skips the gate,
 * or has no name there, fails here.
 */
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { isBotNetMethod } from '../../src/shared/bots/personal/methodTable'
import { LIVE_KINDS, type LiveKind } from '../../src/shared/bridge/live'
import { newId, type RpcId, type StreamId } from '../../src/shared/net'
import { TUNNEL_KINDS } from '../../src/shared/net/tunnel'
import { ME, type Person } from '../../src/shared/accessByPerson'
import type { Level } from '../../src/shared/people'
import { PersonAccess } from '../../src/mms/access/PersonAccess'
import { HANDSHAKE as SHAKES, OWNER_ONLY, REACHABLE, READS, TUNNEL_NAMES, VIEW_NAMES } from '../../src/mms/access/reachable'
import type { MousseMainService } from '../../src/mms/MousseMainService'
import { OPENINGS } from '../../src/mms/netEngine/session/host'
import { Channel, ENGINE_LABELS, type EngineLabel } from '../../src/mms/netEngine/session/transport'
import { linkedOverOldNet } from '../net/bridge/routed/oldNetFixture'
import { cleanupAll, linked } from '../net/bridge/routed/routerFixture'

afterAll(cleanupAll)

/** What anybody may open, Off too: who each other is, what they may do here, and asking for more. */
const HANDSHAKE = ['net.info', 'bridge.access.mine']
const TRANSFER = ['ready', 'import', 'activate', 'ack', 'retirement'].map((step) => `authority.transfer.${step}`)
const EXCHANGE = ['access.open', 'access.state', 'access.watch', 'pairback']

/** The names the owner's gate was asked for, and the ones it let through. */
function watchGate(owner: MousseMainService) {
  const { access } = owner.net.runtime()
  const asked = new Set<string>(),
    passed = new Set<string>()
  const real = access.gate.bind(access)
  const spy = vi.spyOn(access, 'gate').mockImplementation((node, name, network) => {
    asked.add(name)
    const person = real(node, name, network)
    passed.add(name)
    return person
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
  if (OWNER_ONLY.has(name)) return 'owner_only'
  return level === 'full' || READS.has(name) ? undefined : 'read_only'
}

describe('a person who is Off, over the engine', () => {
  let t: Awaited<ReturnType<typeof linked>>
  let input: StreamId
  const kept = newId('rpc')
  beforeAll(async () => {
    t = await linked()
    // What it made while it could: a change whose result is kept, and a request's artifact it may write and read.
    const thread = t.thread('Plan')
    await t.session().rpc('routed.threads.rename', { threadId: thread.id, name: 'Plan B' }, { id: kept, idem: 'rename', deadlineMs: 15_000 })
    const opened = (await t.session().rpc('bridge.artifacts.open', { forRpcId: newId('rpc'), forMethod: 'bridge.dispatch' }, { id: newId('rpc'), idem: 'open', deadlineMs: 15_000 })) as { id: StreamId }
    input = opened.id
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

  it('opens no stream but the access exchange, whatever its label and first message', async () => {
    const views: Record<LiveKind, object> = {
      lists: {},
      thread: { threadId: 'thread-1' },
      terminal: { threadId: 'thread-1', ptyId: 'pty-1' },
      bots: {},
      bot: { botId: 'bot-0123456789ab' }
    }
    const call = { id: newId('rpc'), deadline: 15_000 }
    const saved = { id: kept, deadline: 15_000, of: 'routed.threads.rename' }
    /** The rest of a first message, where one is needed to say what it opens: one for each thing it can name. */
    const rest: Record<string, object[]> = {
      call: [{ ...call, method: 'routed.threads.list', params: {} }, { ...call, method: 'bots.chat.list', params: {} }],
      cancel: [saved],
      'result.get': [saved],
      view: LIVE_KINDS.map((kind) => ({ kind, ...views[kind] })),
      get: [{ stream: input, blob: 'b' }],
      append: [{ stream: input }],
      'blob.put': [{ stream: input, blob: 'b', bytes: 1, sealed: false }],
      'stage.put': [{ stage: 'stage-1', offset: 0, bytes: 1 }]
    }
    const { bridge } = t.owner
    const served = [vi.spyOn(bridge, 'openView'), vi.spyOn(bridge, 'heldReply'), vi.spyOn(bridge, 'botFile'), vi.spyOn(bridge, 'stagedWrite'), vi.spyOn(bridge.botViews, 'attach'), vi.spyOn(bridge.threadViews, 'attach')]
    for (const label of ENGINE_LABELS) {
      if (label === 'mousse.tunnel') continue
      // Every label is in the table: one that is not opens nothing at all.
      expect(Object.keys(OPENINGS[label] ?? {}), label).not.toEqual([])
      for (const [first, opening] of Object.entries(OPENINGS[label]!))
        for (const more of rest[first] ?? [{}]) {
          // A call, or an earlier one's result or cancel, by its id: these alone leave the gate to the dispatcher.
          const { method = (more as { of?: string }).of, kind } = more as { method?: string; kind?: LiveKind }
          if (method && isBotNetMethod(method) !== (label === 'mousse.botrpc')) continue
          const gate = watchGate(t.owner)
          const said = await open(label, { t: first, ...more })
          gate.stop()
          const what = `${label} ${first} ${method ?? kind ?? ''}`
          const name = opening === null ? method! : typeof opening === 'string' ? opening : opening({ t: first, ...more }, { artifacts: { methodOf: () => 'bridge.dispatch' } } as never)
          expect(REACHABLE.engine.has(name ?? ''), `${what} has a name`).toBe(true)
          expect(gate.asked, `${what} asks the gate`).toContain(name)
          if (EXCHANGE.includes(name)) expect(gate.passed, what).toContain(name)
          else expect([said, gate.passed.has(name)], what).toEqual(['off', false])
        }
      expect(await open(label, { t: 'something.new' }), label).toMatch(/^(bad_request|ended)$/)
    }
    for (const spy of served) {
      expect(spy, spy.getMockName()).not.toHaveBeenCalled()
      spy.mockRestore()
    }
  }, 60_000)

  it('opens no tunnel of any kind', async () => {
    for (const kind of TUNNEL_KINDS) {
      const gate = watchGate(t.owner)
      expect(await open('mousse.tunnel', { t: 'tunnel.open', tunnel: randomBytes(16).toString('hex'), kind, ...(kind === 'loopback' ? { port: 9 } : {}) }), kind).toBe('blocked')
      gate.stop()
      expect(gate.asked, kind).toContain(TUNNEL_NAMES[kind])
    }
  })

  it('is on the record: one row for each thing it was refused, and the rest counted', async () => {
    const { audit } = t.owner.net.runtime()
    const rows = () => audit.recent(1_000, t.callerNode).filter((row) => row.kind === 'refused' && row.method === 'git.log')
    const search = () => refusal(t.session().rpc('routed.git.log', {}, { id: newId('rpc'), deadlineMs: 15_000 }))
    await search()
    expect(rows()).toMatchObject([{ outcome: 'off' }])
    const { count = 1 } = rows()[0]!
    for (let asked = 0; asked < 5; asked++) await search()
    expect(rows()).toMatchObject([{ count: count + 5 }])
    expect(rows()[0]!.person).toBe(t.owner.net.runtime().people.personOf(t.callerNode).id)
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

describe.each(['engine', 'net'] as const)('each level, over the %s networking', (network) => {
  it('opens what it may and nothing else, of everything there is', async () => {
    const t = network === 'engine' ? await linked() : await linkedOverOldNet()
    const rpc = (method: string, params: object) =>
      (network === 'engine' ? t.caller.netEngine.client(t.node) : t.caller.net.session(t.node)).rpc(method, params as never, { id: newId('rpc'), idem: newId('rpc'), deadlineMs: 30_000 })
    const thread = t.thread('Plan')
    const kept = newId('rpc')
    const session = network === 'engine' ? t.caller.netEngine.client(t.node) : t.caller.net.session(t.node)
    await session.rpc('routed.threads.rename', { threadId: thread.id, name: 'Plan B' }, { id: kept, idem: 'rename', deadlineMs: 15_000 })
    // What the calls below would start or change is not this test's: with Full, only the gate is asked.
    const { access, people } = t.owner.net.runtime()
    for (const level of ['full', 'read', 'off'] as const) {
      t.may(level)
      for (const method of t.owner.net.runtime().rpc.methods()) {
        let why: string | undefined
        try {
          access.check(t.callerNode, method, network)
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
    // Nothing the other side said or did made it anybody else, and its name for the thread is the one it gave with Full.
    expect(people.list().map(({ id, level }) => [id === ME, level])).toEqual([[true, 'full'], [false, 'off']])
    expect(t.owner.threads.getThread(thread.id)?.name).toBe('Plan B')
  }, 180_000)
})

describe('what the gate decides', () => {
  const NODE = 'node' as never
  const answers = (person: Partial<Person>) => {
    const refused = vi.fn()
    const access = new PersonAccess({ people: { personOf: () => ({ id: 'person_kim', name: 'Kim', level: 'full', projects: null, ...person }) }, audit: { refused } })
    const ask = (name: string, network: 'net' | 'engine' = 'engine'): string => {
      try {
        access.check(NODE, name, network)
        return 'open'
      } catch (error) {
        return (error as { why: string }).why
      }
    }
    return { access, refused, ask }
  }

  it('lets the owner change people from their own computers, and nobody else, whatever their level', () => {
    expect(OWNER_ONLY.size).toBe(4)
    for (const name of OWNER_ONLY) {
      expect(answers({ id: ME }).ask(name), name).toBe('open')
      expect(answers({}).ask(name), name).toBe('owner_only')
      expect(answers({ level: 'read' }).ask(name), name).toBe('owner_only')
      expect(answers({ level: 'off' }).ask(name), name).toBe('off')
    }
    // Who is there and what each may do is for whoever may do everything else here.
    expect([answers({}).ask('routed.people.list'), answers({ level: 'read' }).ask('routed.people.list')]).toEqual(['open', 'read_only'])
  })

  it('names nothing twice, and nothing in a list that can\'t be opened', () => {
    const all = new Set([...REACHABLE.net, ...REACHABLE.engine])
    for (const list of [READS, SHAKES, OWNER_ONLY]) expect([...list].filter((name) => !all.has(name))).toEqual([])
    expect([...READS].filter((name) => SHAKES.has(name) || OWNER_ONLY.has(name))).toEqual([])
    const { ask } = answers({ id: ME })
    expect(ask('routed.nothing')).toBe('unknown')
    expect(ask('toString')).toBe('unknown')
    expect(ask('threads.list')).toBe('not_offered')
    expect(ask(VIEW_NAMES.lists, 'net')).toBe('not_offered')
  })

  it('logs what it refuses once asked to open it, under no name the other computer made up', () => {
    const { access, refused } = answers({ level: 'read' })
    expect(access.gate(NODE, 'routed.threads.list', 'engine')).toMatchObject({ id: 'person_kim', level: 'read' })
    expect(refused).not.toHaveBeenCalled()
    expect(() => access.gate(NODE, 'routed.git.push', 'engine')).toThrow()
    expect(() => access.gate(NODE, 'made up', 'engine')).toThrow()
    expect(refused.mock.calls).toEqual([
      ['node', 'git.push', 'read_only'],
      ['node', 'unknown', 'unknown']
    ])
  })
})

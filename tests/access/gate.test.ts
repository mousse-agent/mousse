/**
 * The one gate (`mms/access/PersonAccess.ts`): everything another computer can open here passes it, on both networks.
 * Two real daemons, and a walk through what the owner really serves: its registered methods, the engine host's table of
 * openings, the live views and the tunnels. As a blocked device nothing opens but the handshake, and each refusal is the
 * gate's own, so a stream or a method that skips the gate, or has no name there, fails here.
 */
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId, type RpcId, type StreamId } from '../../src/shared/net'
import { ACCESS_CLASSES, REACHABLE, TUNNEL_NAMES, VIEW_NAMES, type AccessClass } from '../../src/shared/net/accessClasses'
import { TUNNEL_KINDS } from '../../src/shared/net/tunnel'
import type { BridgeArtifacts } from '../../src/mms/bridge/artifacts'
import { botSendMethod } from '../../src/mms/bridge/remote/RemoteBots'
import type { RoutedStaging } from '../../src/mms/bridge/routed/staging'
import { PersonAccess } from '../../src/mms/access/PersonAccess'
import type { NodePolicy } from '../../src/mms/net/store/nodePolicy'
import type { MousseMainService } from '../../src/mms/MousseMainService'
import { OPENINGS } from '../../src/mms/netEngine/session/host'
import { Channel, ENGINE_LABELS, type EngineLabel } from '../../src/mms/netEngine/session/transport'
import { linkedOverOldNet } from '../net/bridge/routed/oldNetFixture'
import { cleanupAll, linked } from '../net/bridge/routed/routerFixture'

afterAll(cleanupAll)

/** What a blocked device may still open: who each other is, what it may do here, and asking for more. */
const HANDSHAKE = ['net.info', 'bridge.access.mine', 'bridge.access.lower']
const TRANSFER = ['ready', 'import', 'activate', 'ack', 'retirement'].map((step) => `authority.transfer.${step}`)

/** The names the owner's gate was asked for, and the ones it let through. */
function watchGate(owner: MousseMainService) {
  const { access } = owner.net.runtime()
  const asked = new Set<string>(),
    passed = new Set<string>()
  const real = access.gate.bind(access)
  const spy = vi.spyOn(access, 'gate').mockImplementation((node, name, network) => {
    asked.add(name)
    real(node, name, network)
    passed.add(name)
  })
  return { asked, passed, stop: () => spy.mockRestore() }
}
const refusal = (work: Promise<unknown>) =>
  work.then(
    () => 'opened',
    (error: { code?: string; details?: { reason?: string } }) => error.details?.reason ?? error.code
  )

describe('a blocked device, over the engine', () => {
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
    await t.policy({ blocked: true })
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
      if (!HANDSHAKE.includes(method)) expect(why, method).toBe(Object.hasOwn(REACHABLE.engine, method) ? 'blocked' : 'not_offered')
  }, 60_000)

  it('gets no saved result', async () => {
    const gate = watchGate(t.owner)
    expect(await refusal(t.session().rpcResult(kept, { deadlineMs: 15_000 }))).toBe('blocked')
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
      expect([...gate.asked], what).toEqual([name])
      if (label === 'mousse.hello') expect(gate.passed, what).toContain(name)
      else expect([said, gate.passed.size], what).toEqual(['blocked', 0])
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
      expect(gate.asked.size, first.t).toBe(1)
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
    const rows = () => audit.recent(1_000, t.callerNode).filter((row) => row.kind === 'refused' && row.method === 'git.log')
    const calls = () => audit.reads(t.callerNode).reduce((sum, total) => sum + total.calls, 0)
    const search = () => refusal(t.session().rpc('routed.git.log', {}, { id: newId('rpc'), deadlineMs: 15_000 }))
    await search()
    expect(rows()).toMatchObject([{ outcome: 'blocked' }])
    const before = calls()
    for (let asked = 0; asked < 5; asked++) await search()
    expect(rows()).toHaveLength(1)
    // It read nothing: a refusal is no read.
    expect(calls()).toBe(before)
  })
})

describe('a blocked device, over the older networking', () => {
  it('calls nothing but the handshake, and gets no saved result; a read has none for anybody', async () => {
    const t = await linkedOverOldNet()
    const session = t.caller.net.session(t.node)
    const thread = t.thread('Plan')
    const kept = newId('rpc')
    await session.rpc('routed.threads.rename', { threadId: thread.id, name: 'Plan B' }, { id: kept, idem: 'rename', deadlineMs: 15_000 })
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

    await t.owner.net.request('bridge.policy', { node: t.callerNode, blocked: true })

    const gate = watchGate(t.owner)
    const methods = t.owner.net.runtime().rpc.methods()
    const said: Array<readonly [string, unknown]> = []
    // Fewer at once than a session takes.
    for (let at = 0; at < methods.length; at += 16)
      said.push(
        ...(await Promise.all(
          methods.slice(at, at + 16).map(async (method) => [method, await refusal(session.rpc(method, {}, { id: newId('rpc'), idem: newId('rpc'), deadlineMs: 30_000 }))] as const)
        ))
      )
    expect(methods.filter((method) => !gate.asked.has(method))).toEqual([])
    expect([...gate.passed].sort()).toEqual([...HANDSHAKE, ...TRANSFER].sort())
    for (const [method, why] of said) if (!gate.passed.has(method)) expect(why, method).toBe('blocked')
    expect(await refusal(session.rpcResult(kept as RpcId, { deadlineMs: 15_000 }))).toBe('blocked')
    // The download is refused, told to the record each time, and on it once.
    const { audit } = t.owner.net.runtime()
    const rows = () => audit.recent(1_000, t.callerNode).filter((row) => row.kind === 'refused' && row.method === 'threads.create').length
    const told = vi.spyOn(audit, 'refused')
    expect(await refusal(download())).toBe('forbidden')
    // `blob.get` itself, with nothing asked before it: this computer still expects that result.
    ;(t.caller.bridge.artifacts as unknown as { expected: Map<RpcId, object> }).expected.set(rpc, { method: 'threads.create', target: t.node })
    for (let asked = 0; asked < 2; asked++) expect(await refusal(session.getBlob(made.ref.stream, made.ref.blob))).toBe('forbidden')
    expect(told.mock.calls).toEqual(Array(3).fill([t.callerNode, 'threads.create', 'blocked']))
    expect(rows()).toBe(1)
    gate.stop()
  }, 120_000)
})

describe('what the gate decides', () => {
  const open: NodePolicy = { blocked: false, work: true, terminal: true, editor: true, bots: 'full', maxPermissionMode: 'full', agentReach: 'all' } as NodePolicy
  const answers = (policy: Partial<NodePolicy>, workOnThreads = true) => {
    const refused = vi.fn()
    const access = new PersonAccess({ policy: { get: () => ({ ...open, ...policy }) }, audit: { refused }, workOnThreads: () => workOnThreads })
    const ask = (name: string, network: 'net' | 'engine' = 'engine'): string => {
      try {
        access.check('node' as never, name, network)
        return 'open'
      } catch (error) {
        return (error as { why: string }).why
      }
    }
    return { access, refused, ask }
  }
  /** One name of each class. */
  const NAMES: Record<AccessClass, string> = {
    handshake: 'net.info',
    view: 'routed.threads.list',
    bots_use: 'bots.chat.send',
    bots_full: 'bots.update',
    speech: 'speech.listen',
    work: 'routed.orchestrator.send',
    terminal: 'routed.pty.create',
    ports: TUNNEL_NAMES.loopback,
    editor: TUNNEL_NAMES.ssh,
    update: 'update.install',
    devices_view: 'routed.devices.read',
    devices_full: 'routed.devices.block'
  }

  it.each<[string, Partial<NodePolicy>, Partial<Record<AccessClass, string>>]>([
    ['everything on', {}, {}],
    ['work off', { work: false }, { work: 'work_off', ports: 'terminal_off', update: 'full_control_needed', devices_full: 'full_control_needed' }],
    ['terminal off', { terminal: false }, { terminal: 'terminal_off', ports: 'terminal_off', update: 'full_control_needed', devices_full: 'full_control_needed' }],
    ['editor off', { editor: false }, { editor: 'editor_off', update: 'full_control_needed', devices_full: 'full_control_needed' }],
    ['bots at Use', { bots: 'use' }, { bots_full: 'bots_full_needed' }],
    ['bots off', { bots: 'off' }, { bots_use: 'bots_off', bots_full: 'bots_off' }]
  ])('%s', (_name, policy, refusals) => {
    const { ask } = answers(policy)
    for (const name of ACCESS_CLASSES) expect(ask(NAMES[name]), name).toBe(refusals[name] ?? 'open')
  })

  it('refuses every routed name while this computer lets no other work here, and a name nobody knows always', () => {
    const { ask } = answers({}, false)
    for (const name of Object.keys(REACHABLE.engine)) if (name.startsWith('routed.')) expect(ask(name), name).toBe('setting_off')
    expect(ask('bots.chat.send')).toBe('open')
    expect(ask('routed.nothing')).toBe('unknown')
    expect(ask('toString')).toBe('unknown')
    expect(ask('threads.list')).toBe('not_offered')
    expect(ask(VIEW_NAMES.lists, 'net')).toBe('not_offered')
  })

  it('logs what it refuses once asked to open it, under no name the other computer made up', () => {
    const { access, refused } = answers({ work: false })
    access.gate('node' as never, 'routed.threads.list', 'engine')
    expect(refused).not.toHaveBeenCalled()
    expect(() => access.gate('node' as never, 'routed.git.push', 'engine')).toThrow()
    expect(() => access.gate('node' as never, 'made up', 'engine')).toThrow()
    expect(refused.mock.calls).toEqual([
      ['node', 'git.push', 'work_off'],
      ['node', 'unknown', 'unknown']
    ])
  })
})

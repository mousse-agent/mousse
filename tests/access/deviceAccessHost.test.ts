/**
 * Who may see and change what the devices of a computer may do there (`docs/plans/access-by-device.md`), between real
 * services: its own windows and command line, two computers with Full, one with less, and a phone.
 */
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { endsText, executeAccessCommand, prepareAccessCommand } from '../../src/cli/commands/access'
import { parseArgs } from '../../src/cli/parseArgs'
import type { AccessMethod, AccessView } from '../../src/shared/access'
import { routedNetMethod } from '../../src/shared/bridge/routed'
import { newId, type NodeId, type RpcId } from '../../src/shared/net'
import { Fabric, type Computer } from '../netEngine/checks/harness'
import { peersOf } from '../netEngine/linkStateKit'
import { give, modeHere, modesOf } from './modes'

const fabric = new Fabric()
let desk: Computer
/** Two other computers: what each is on `desk`, and `desk` on it. */
let laptop: { on: Computer; node: NodeId; host: NodeId }, server: typeof laptop
/** Two bots of `desk`. */
let alpha: string, beta: string

beforeAll(async () => {
  desk = await fabric.computer('modes-desk')
  const pair = async (name: string) => {
    const on = await fabric.computer(name)
    const { callerOnOwner: node, ownerOnCaller: host } = await fabric.pair(desk, on)
    await fabric.connect(on, host)
    return { on, node, host }
  }
  laptop = await pair('modes-laptop')
  server = await pair('modes-server')
  const { service } = desk.mms.personalBots!
  const make = async (name: string) => (await service.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: 'Helps.', clientRequestId: `make-${name}` })).bot.id
  alpha = await make('Alpha')
  beta = await make('Beta')
}, 120_000)
afterAll(() => fabric.close(), 60_000)
beforeEach(() => {
  give(desk, laptop.node, 'full')
  give(desk, server.node, 'full')
})

const local = (method: AccessMethod, params: Record<string, unknown> = {}): Promise<any> => desk.dispatch(method, params, true)
/** Another computer asks this one. */
const from = async ({ on, host }: typeof laptop, method: AccessMethod, params: Record<string, unknown> = {}): Promise<any> => {
  const change = ['deviceAccess.list', 'deviceAccess.ends', 'deviceAccess.activity'].includes(method) ? {} : { clientRequestId: newId('rpc') }
  const reply = (await on.mms.netEngine.client(host).rpc(routedNetMethod(method), { ...params, ...change }, {
    id: newId('rpc') as RpcId,
    ...(change.clientRequestId ? { idem: change.clientRequestId } : {}),
    deadlineMs: 10_000
  })) as { ok: boolean; result: unknown; error: { code: string; details?: { reason?: string } } }
  if (!reply.ok) throw reply.error
  return reply.result
}
const refusal = (work: Promise<unknown>) =>
  work.then(() => 'done', (error: { code?: string; details?: { reason?: string } }) => error.details?.reason ?? error.code)
const levels = (view: AccessView) => Object.fromEntries(view.devices.map(({ device, level }) => [device, level]))
/** Everything there is to ask, about the server; `mutates`: what changes something. */
const reads = (): Array<[AccessMethod, Record<string, unknown>]> => [
  ['deviceAccess.list', {}],
  ['deviceAccess.ends', { device: server.node, remove: true }],
  ['deviceAccess.activity', { device: server.node }]
]
const changes = (): Array<[AccessMethod, Record<string, unknown>]> => [
  ['deviceAccess.set', { device: server.node, level: 'off' }],
  ['deviceAccess.set', { device: server.node, projects: [null] }],
  ['deviceAccess.clearRules', { device: server.node }],
  ['deviceAccess.setBots', { device: server.node, botIds: [], scope: [alpha] }],
  ['deviceAccess.setBot', { botId: alpha, choice: { mode: 'all' } }],
  ['deviceAccess.remove', { device: server.node }]
]

describe('which devices with Full use a bot', () => {
  beforeEach(() => {
    for (const bot of [alpha, beta]) desk.mms.botPrivacy.set(bot, false)
  })
  /** Who reaches each bot, as every list and call of another device asks it. */
  const seen = () => Object.fromEntries([['alpha', alpha], ['beta', beta]].map(([name, bot]) =>
    [name, [['laptop', laptop.node], ['server', server.node]].filter(([, node]) => desk.mms.botReach!.canReach(bot!, node as NodeId)).map(([device]) => device)]))
  const EVERY = { alpha: ['laptop', 'server'], beta: ['laptop', 'server'] }
  const setBots = (botIds: string[], scope = [alpha, beta]): [AccessMethod, Record<string, unknown>] => ['deviceAccess.setBots', { device: server.node, botIds, scope }]
  const setBot = (botId: string, choice: unknown): [AccessMethod, Record<string, unknown>] => ['deviceAccess.setBot', { botId, choice }]

  it('is picked on that computer and from a device with Full, by device or by bot', async () => {
    for (const ask of [local, (method: AccessMethod, params?: Record<string, unknown>) => from(laptop, method, params)]) {
      const view = (await ask(...setBots([beta]))) as AccessView
      expect(seen()).toEqual({ alpha: ['laptop'], beta: ['laptop', 'server'] })
      expect(view.devices.find(({ device }) => device === server.node)!.bots).toEqual({ on: [beta] })
      await ask(...setBots([alpha, beta]))
      expect(seen()).toEqual(EVERY)
      await ask(...setBot(alpha, { mode: 'chosen', nodes: [laptop.node] }))
      expect(seen()).toEqual({ alpha: ['laptop'], beta: ['laptop', 'server'] })
      await ask(...setBot(alpha, { mode: 'all' }))
      expect(seen()).toEqual(EVERY)
    }
    // It comes on top of Full, and never instead of it.
    give(desk, server.node, 'read')
    expect(seen()).toEqual({ alpha: ['laptop'], beta: ['laptop'] })
    expect(await refusal(local(...setBots([alpha])))).toBe('bad_request')
  }, 60_000)

  it('hides a bot from a device it is not shared with, which can neither share it nor change it unseen', async () => {
    await local(...setBot(beta, { mode: 'chosen', nodes: [server.node] }))
    const view = (await from(laptop, 'deviceAccess.list')) as AccessView
    expect(view.bots!.map(({ botId }) => botId)).toEqual([alpha])
    expect(JSON.stringify(view)).not.toContain(beta)
    // The same answer as for a bot that is not there.
    for (const bot of [beta, 'bot_nothing']) expect(await refusal(from(laptop, ...setBot(bot, { mode: 'all' })))).toBe('not_found')
    // The last bot it lists goes off for the server; the one it doesn't see stays on.
    for (const scope of [[alpha], [alpha, beta]]) {
      await from(laptop, ...setBots([], scope))
      expect(seen()).toEqual({ alpha: ['laptop'], beta: ['server'] })
    }
    await from(laptop, ...setBots([alpha, beta]))
    expect(seen()).toEqual({ alpha: ['laptop', 'server'], beta: ['server'] })
  }, 60_000)

  it('is not changed by a device for itself', async () => {
    expect(await refusal(from(laptop, 'deviceAccess.setBots', { device: laptop.node, botIds: [], scope: [alpha] }))).toBe('bad_request')
    for (const choice of [{ mode: 'chosen', nodes: [server.node] }, { mode: 'all', except: [laptop.node] }])
      expect(await refusal(from(laptop, ...setBot(alpha, choice)))).toBe('bad_request')
    expect(seen()).toEqual(EVERY)
  }, 60_000)

  it('is about the device: it keeps its bots, and goes without the others, when it pairs again', async () => {
    // Identities as the helper gives them: a device's key comes from its own.
    const identity = (name: string) => createHash('sha256').update(name).digest('hex')
    const home = await fabric.computer('again-home', undefined, identity('again-home'))
    const guest = await fabric.computer('again-guest', undefined, identity('again-guest'))
    const { callerOnOwner: before } = await fabric.pair(home, guest)
    const { service } = home.mms.personalBots!
    const make = async (name: string) => (await service.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: 'Helps.', clientRequestId: `again-${name}` })).bot.id
    const [out, kept] = [await make('Out'), await make('Kept')]
    const ask = (method: AccessMethod, params: Record<string, unknown> = {}) => home.dispatch(method, params, true) as Promise<AccessView>
    await ask('deviceAccess.setBot', { botId: out, choice: { mode: 'all', except: [before] } })
    await ask('deviceAccess.setBot', { botId: kept, choice: { mode: 'chosen', nodes: [before] } })
    const reach = (node: NodeId) => [out, kept].map((bot) => home.mms.botReach!.canReach(bot, node))
    expect(reach(before)).toEqual([false, true])

    // What every way of pairing again writes: a new row under a new id, with the mode of the old one.
    const { localId: _id, ownEnrollment: _own, ...row } = peersOf(home).get(before)!
    const { localId: after } = peersOf(home).replaceWith(before, row)
    expect([after === before, modeHere(home, after).level]).toEqual([false, 'full'])
    expect(reach(after)).toEqual([false, true])
    const { devices, bots } = await ask('deviceAccess.list')
    expect(devices.map(({ device, bots }) => [device, bots?.on])).toEqual([[after, [kept]]])
    expect(bots!.map(({ choice }) => choice)).toEqual(expect.arrayContaining([{ mode: 'all', except: [after] }, { mode: 'chosen', nodes: [after] }]))
    // A page that still has the old id saves the same.
    await ask('deviceAccess.setBot', { botId: out, choice: { mode: 'all', except: [before] } })
    expect(reach(after)).toEqual([false, true])
  }, 60_000)

  it('still leaves out a device that was removed, when the others are changed', async () => {
    desk.mms.botPrivacy.setDeviceChoice(alpha, { mode: 'all', except: ['cmp_gone'] })
    await local(...setBot(alpha, { mode: 'all', except: [server.node] }))
    expect(desk.mms.botPrivacy.deviceChoice(alpha)).toEqual({ mode: 'all', except: ['cmp_gone', server.node].sort() })
  })

  it('stops a bot no device uses from taking offered messages, and keeps those of the others', async () => {
    const { botOfferAccess } = desk.mms
    for (const bot of [alpha, beta]) botOfferAccess!.set(bot, true)
    await local(...setBot(alpha, { mode: 'chosen', nodes: [] }))
    await local(...setBot(beta, { mode: 'chosen', nodes: [laptop.node] }))
    expect([alpha, beta].map((bot) => botOfferAccess!.open(bot))).toEqual([false, true])
    // Opened to them again while private, it stays open when only another bot changes.
    botOfferAccess!.set(alpha, true)
    await local(...setBots([]))
    expect(botOfferAccess!.open(alpha)).toBe(true)
  })

  it('takes nothing that is not a list of bots or a choice', async () => {
    const device = server.node
    for (const [method, params] of [
      ['deviceAccess.setBots', { device, botIds: [alpha] }],
      ['deviceAccess.setBots', { device, botIds: alpha, scope: [alpha] }],
      ['deviceAccess.setBots', { device, botIds: [], scope: [alpha], level: 'full' }],
      ['deviceAccess.setBots', { device: newId('node'), botIds: [], scope: [alpha] }],
      setBot(alpha, undefined),
      setBot(alpha, { mode: 'none' }),
      setBot(alpha, { mode: 'chosen' }),
      setBot(alpha, { mode: 'chosen', nodes: [''] }),
      setBot(alpha, { mode: 'all', except: [newId('node')] }),
      setBot(alpha, { mode: 'all', nodes: [] }),
      setBot('bot_nothing', { mode: 'all' })
    ] as Array<[AccessMethod, Record<string, unknown>]>)
      expect(await refusal(local(method, params)), JSON.stringify([method, params])).not.toBe('done')
    expect(seen()).toEqual(EVERY)
  })
})

describe('what the devices of a computer may do there', () => {
  it('is seen and changed on that computer, and from a device with Full', async () => {
    for (const ask of [local, (method: AccessMethod, params?: Record<string, unknown>) => from(laptop, method, params)]) {
      expect(levels(await ask('deviceAccess.list'))).toEqual({ [laptop.node]: 'full', [server.node]: 'full' })
      expect(levels(await ask('deviceAccess.set', { device: server.node, level: 'read', projects: [null] }))).toEqual({ [laptop.node]: 'full', [server.node]: 'read' })
      expect(modeHere(desk, server.node)).toEqual({ level: 'read', projects: [null] })
      // A new level alone starts at all projects.
      await ask('deviceAccess.set', { device: server.node, level: 'read' })
      expect(modeHere(desk, server.node)).toEqual({ level: 'read', projects: null })
      await ask('deviceAccess.set', { device: server.node, level: 'full' })
      expect(modeHere(desk, server.node).level).toBe('full')
    }
    const { devices } = (await from(laptop, 'deviceAccess.list')) as AccessView
    expect(devices.map(({ device, caller }) => [device, caller])).toEqual([[laptop.node, true], [server.node, undefined]])
    expect(((await local('deviceAccess.list')) as AccessView).devices.some(({ caller }) => caller)).toBe(false)
  }, 60_000)

  it('keeps what was ticked for a device while it is Full or Off, until all projects are picked', async () => {
    const device = server.node
    const ticked = (view: AccessView) => view.devices.find((row) => row.device === device)!.ticked
    const set = async (change: object): Promise<AccessView> => local('deviceAccess.set', { device, ...change })
    expect(ticked(await set({ level: 'read', projects: [null] }))).toBeUndefined()
    expect(ticked(await set({ level: 'full' }))).toEqual([null])
    expect(ticked(await set({ level: 'off' }))).toEqual([null])
    // Whoever changes it is told.
    expect(ticked(await from(laptop, 'deviceAccess.list'))).toEqual([null])
    await set({ level: 'read' })
    expect(ticked(await set({ level: 'full' }))).toBeUndefined()
  }, 60_000)

  it.each(['read', 'off'] as const)('is neither shown to a device set to %s nor changed by it, itself included', async (level) => {
    give(desk, laptop.node, level)
    const itself: Array<[AccessMethod, Record<string, unknown>]> = [['deviceAccess.set', { device: laptop.node, level: 'full' }]]
    for (const [method, params] of [...reads(), ...changes(), ...itself])
      expect(await refusal(from(laptop, method, params)), method).toBe(level === 'read' ? 'read_only' : 'off')
    expect([modeHere(desk, laptop.node).level, modeHere(desk, server.node)]).toEqual([level, { level: 'full', projects: null }])
    expect(desk.mms.netEngine.status().devices).toHaveLength(2)
  }, 60_000)

  it('is not shown to a device that loses Full, nor changed by it, while it waits', async () => {
    const { peers } = desk.mms
    const real = peers.nodes.bind(peers)
    /** The laptop loses Full while the devices are read, which is after its call was let in. */
    const during = () =>
      vi.spyOn(peers, 'nodes').mockImplementationOnce(async () => {
        give(desk, laptop.node, 'read')
        return real()
      })
    during()
    expect(await from(laptop, 'deviceAccess.list').then((view: AccessView) => view.devices, () => [])).toEqual([])
    give(desk, laptop.node, 'full')
    during()
    expect(await refusal(from(laptop, 'deviceAccess.set', { device: server.node, level: 'off' }))).toBe('read_only')
    expect(modeHere(desk, server.node).level).toBe('full')
    give(desk, laptop.node, 'full')
    // The same of its bots: Full is there when the change starts, and gone once the devices are read.
    const host = desk.mms.deviceAccess
    const asked = host.requireFull.bind(host)
    vi.spyOn(host, 'requireFull').mockImplementationOnce((caller) => {
      const store = asked(caller)
      give(desk, laptop.node, 'read')
      return store
    })
    expect(await refusal(host.handle(laptop.node, 'deviceAccess.setBots', { device: server.node, botIds: [], scope: [alpha] }))).toBe('read_only')
    expect(desk.mms.botPrivacy.every(alpha)).toBe(true)
  }, 60_000)

  it('takes no change that says more or less than it means', async () => {
    const device = server.node
    for (const [method, params] of [
      ['deviceAccess.set', { device }],
      ['deviceAccess.set', { level: 'off' }],
      ['deviceAccess.set', { device: 'nod_nothing', level: 'off' }],
      ['deviceAccess.set', { device: newId('node'), level: 'off' }],
      ['deviceAccess.set', { device, level: 'work' }],
      ['deviceAccess.set', { device, level: 'read', projects: 'all' }],
      ['deviceAccess.set', { device, level: 'read', projects: ['one', 'one'] }],
      // Projects are a part of Read-only, and nothing else.
      ['deviceAccess.set', { device, projects: ['one'] }],
      ['deviceAccess.set', { device, level: 'full', projects: ['one'] }],
      ['deviceAccess.set', { device, level: 'read', terminal: true }],
      ['deviceAccess.set', { device, remove: true }],
      ['deviceAccess.set', { device, level: 'off', confirmed: 'yes' }],
      ['deviceAccess.remove', { device, level: 'off' }],
      ['deviceAccess.remove', { device: 'nod_nothing' }],
      ['deviceAccess.activity', {}],
      ['deviceAccess.activity', { device, projects: null }],
      ['deviceAccess.clearRules', { device, ruleId: 'a-rule' }],
      ['deviceAccess.clearRules', { device, threadId: 'a-thread' }]
    ] as Array<[AccessMethod, Record<string, unknown>]>)
      expect(await refusal(local(method, params)), JSON.stringify([method, params])).not.toBe('done')
    expect(modeHere(desk, device)).toEqual({ level: 'full', projects: null })
  })

  it('is Off for a device nobody has picked a mode for, and says so', async () => {
    modesOf(desk.mms).forget([server.node])
    const row = async () => ((await local('deviceAccess.list')) as AccessView).devices.find(({ device }) => device === server.node)
    expect(await row()).toMatchObject({ level: 'off', projects: null, fresh: true })
    expect(await refusal(from(server, 'deviceAccess.list'))).toBe('off')
    await local('deviceAccess.set', { device: server.node, level: 'full' })
    expect(await row()).toMatchObject({ level: 'full' })
    expect(await row()).not.toHaveProperty('fresh')
    expect(levels(await from(server, 'deviceAccess.list'))).toMatchObject({ [server.node]: 'full' })
  }, 60_000)

  it('lists a device under its own name to another computer, never a nickname given here', async () => {
    desk.mms.deviceNicknames.set(server.node, 'The noisy one')
    const name = ({ devices }: AccessView) => devices.find(({ device }) => device === server.node)!.name
    expect(name(await local('deviceAccess.list'))).toBe('The noisy one')
    expect(name(await from(laptop, 'deviceAccess.list'))).not.toBe('The noisy one')
    desk.mms.deviceNicknames.set(server.node, undefined)
  })

  it('is for computers: a phone with Full sees and changes nothing of it', async () => {
    peersOf(desk).update(laptop.node, { deviceKind: 'phone' })
    try {
      for (const [method, params] of [...reads(), ...changes()])
        expect(await refusal(from(laptop, method, params)), method).toMatch(/^(not_a_computer|forbidden)$/)
    } finally {
      peersOf(desk).update(laptop.node, { deviceKind: undefined })
    }
  }, 60_000)
})

describe('mousse-cli access', () => {
  /** What it prints for one command line, on the computer itself. */
  const cli = async (...words: string[]): Promise<string> => {
    let said = ''
    const request = prepareAccessCommand(parseArgs(['access', ...words]))
    await executeAccessCommand(request, { request: local as never }, (_value, text) => void (said = text))
    return said
  }
  const row = (text: string) => text.split('\n').find((line) => line.includes(server.node))

  it('lists the devices, and changes them by name or id', async () => {
    const { name } = ((await local('deviceAccess.list')) as AccessView).devices.find(({ device }) => device === server.node)!
    expect(row(await cli())).toMatch(/Full/)
    expect(row(await cli('set', name.toUpperCase(), 'read', '--projects', 'none'))).toMatch(/Read-only in threads in no project/)
    expect(row(await cli('set', server.node, '--projects', 'all'))).toMatch(/Read-only {2}/)
    expect(row(await cli('set', server.node, 'full'))).toMatch(/Full/)
    expect(await cli('set', name, 'off', '--check')).toBe('Stops nothing.')
    expect(modeHere(desk, server.node).level).toBe('full')
    modesOf(desk.mms).forget([server.node])
    expect(row(await cli())).toMatch(/Off \(nothing picked yet\)/)
  }, 60_000)

  it('refuses what it can’t read before anything is asked', () => {
    for (const line of ['nobody', 'list a', 'set', 'set a', 'set a work', 'set a read more', 'set a read --projects', 'remove', 'remove a b', 'list --check', 'set a full --name Kim'])
      expect(() => prepareAccessCommand(parseArgs(['access', ...line.split(' ')])), line).toThrow()
  })

  it('says what a change would stop, by kind', () => {
    expect(endsText({ turns: 2, messages: 0, goals: 0, schedules: 1, terminals: 0 })).toBe('Stops 2 turns and 1 schedule.')
    expect(endsText({ turns: 1, messages: 3, goals: 0, schedules: 0, terminals: 1 })).toBe('Stops 1 turn, 3 waiting messages and 1 terminal.')
  })
})

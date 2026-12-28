// The joint bench (docs/groups-bench.md, "The joint check"): the desktop half of the phone + computer checks. These run
// against made-up parts only: the stand-in for the system confirmation, pairing through a made-up window, the world the
// phone's steps use, and how a run counts what it did. The apps, the server and the phone are the bench's own job.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { consentStandIn, GROUP_CONFIRMATION, SIMULATED } from '../scripts/groups-bench/consent.mjs'
import { Desktop } from '../scripts/groups-bench/desktop.mjs'
import { desktopSide } from '../scripts/groups-bench/joint-desktop.mjs'
import { Server } from '../scripts/groups-bench/server.mjs'
import { addressOf, pairPhone, setPhoneAccess, turnOnNetworking } from '../scripts/groups-bench/pairing.mjs'
import { APPROVAL_CALLS, groupsOn, lacking, notOffered, ownerKeyOf, person, PHONE_ROUTES, PRIVATE_CALLS, readOffers, ROUTES_FILE, serverBots, serverPrivate, serverPrivateMessages, serverRoles } from '../scripts/groups-bench/joint.mjs'
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { BASIC, chosen, jointSummary, notOfferedYet, PHONE_HALF, phoneHalf, runScenarios, scenarioReport } from '../scripts/groups-bench/joint-run.mjs'
import { mkdirSync, writeFileSync } from 'node:fs'

const groupDialog = { type: 'question', message: GROUP_CONFIRMATION, buttons: ['Cancel', 'Confirm'], cancelId: 0, defaultId: 0, noLink: true }
const folder = () => {
  const made = mkdtempSync(join(process.env.GROUPS_BENCH_TEST_TMP ?? tmpdir(), 'joint-'))
  onTestFinished(() => rmSync(made, { recursive: true, force: true }))
  return made
}

describe('private readback through the desktop window', () => {
  const place = { groupId: 'desktop-handle', channelId: 'channel' }
  const conversation = { ...place, conversationId: 'conversation' }
  const message = { messageId: 'first', text: 'hello' }
  const page = { ...place, messages: [{ ...message, memberId: 'sender' }] }
  const read = (open: () => unknown) => desktopSide({
    place,
    desktop: {
      async request(method: string, input: unknown) {
        if (method === 'groups.private.list') {
          expect(input).toEqual(place)
          return { conversations: [conversation] }
        }
        expect(method).toBe('groups.private.open')
        expect(input).toEqual({ groupId: place.groupId, conversationId: conversation.conversationId })
        return open()
      },
    },
  })

  it('keeps the original message ID and recovers after a denied read', async () => {
    let allowed = false
    const side = read(() => {
      if (!allowed) throw new Error('access_denied')
      return page
    })
    await expect(side.conversations()).rejects.toThrow('access_denied')
    allowed = true
    expect(await side.conversations()).toStrictEqual([{ conversationId: 'conversation', messages: [message] }])
  })

  it.each([
    { conversationId: 'conversation', page },
    { ...page, groupId: 'other' },
    { ...page, channelId: 'other' },
    { ...page, messages: [{ text: 'hello' }] },
  ])('refuses a stale or incomplete window reply %#', async (reply) => {
    await expect(read(() => reply).conversations()).rejects.toThrow(/desktop/)
  })
})

describe('the stand-in for the system confirmation', () => {
  it('cancels the Group confirmation unless a step armed it, and says it is simulated', () => {
    const lines: string[] = []
    const standIn = consentStandIn((line: string) => lines.push(line))
    expect(standIn.answer('showMessageBox', [{}, groupDialog]).response).toBe(0)
    expect(lines).toEqual([`${SIMULATED}: Cancel`])
    expect(standIn.answers).toEqual({ confirmed: 0, cancelled: 1, others: 0 })
  })

  it('confirms once for each arming, and cancels the next', () => {
    const lines: string[] = []
    const standIn = consentStandIn((line: string) => lines.push(line))
    standIn.arm()
    standIn.arm()
    expect(standIn.answer('showMessageBox', [{}, groupDialog])).toEqual({ response: 1, confirm: true })
    expect(standIn.answer('showMessageBox', [groupDialog]).response).toBe(0)
    expect(lines).toEqual([`${SIMULATED}: Confirm`, `${SIMULATED}: Cancel`])
    expect(standIn.armed).toBe(false)
  })

  it('never gives a Confirm to another dialog, and keeps it armed for the Group confirmation', () => {
    const lines: string[] = []
    const standIn = consentStandIn((line: string) => lines.push(line))
    standIn.arm()
    expect(standIn.answer('showMessageBox', [{ message: 'Quit Mousse?', buttons: ['Cancel', 'Quit'] }]).response).toBe(0)
    expect(standIn.answer('showMessageBox', [{ message: GROUP_CONFIRMATION, buttons: ['Cancel', 'Delete'] }]).response).toBe(0)
    expect(standIn.answer('showMessageBoxSync', [groupDialog]).response).toBe(0)
    expect(standIn.answer('showErrorBox', ['Oops', 'detail']).response).toBe(0)
    expect(standIn.armed).toBe(true)
    expect(standIn.answers).toEqual({ confirmed: 0, cancelled: 0, others: 4 })
    expect(lines.every((line) => line.startsWith('native dialog: '))).toBe(true)
  })

  it('can be disarmed before it is used', () => {
    const standIn = consentStandIn(() => {})
    standIn.arm()
    standIn.disarm()
    expect(standIn.answer('showMessageBox', [groupDialog]).response).toBe(0)
  })

  it('answers every dialog of the app in the bench entry, and nothing in the app is changed', () => {
    const entry = readFileSync(join(import.meta.dirname, '../scripts/groups-bench/desktop-main.mjs'), 'utf8')
    expect(entry).toMatch(/for \(const name of \['showErrorBox', 'showMessageBox', 'showMessageBoxSync'\]\)\s*\n\s*dialog\[name\] = \(\.\.\.args\) => \{\s*\n\s*const \{ response \} = standIn\.answer\(name, args\)/)
    const app = readFileSync(join(import.meta.dirname, '../src/main/ipc/groupConsent.ts'), 'utf8')
    expect(app).toContain(`message: '${GROUP_CONFIRMATION}'`)
    expect(app).toContain("buttons: ['Cancel', 'Confirm'], cancelId: 0")
  })

  it('is armed and read over the pipe to the window', async () => {
    const desktop = new Desktop({ home: folder(), log: () => {} })
    const sent: unknown[] = []
    const listeners: ((reply: unknown) => void)[] = []
    Object.assign(desktop, {
      next: 0,
      waiting: new Map(),
      app: {
        child: {
          connected: true,
          send(body: { id: number; bench?: string }) {
            sent.push(body)
            setTimeout(() => (desktop as any).waiting.get(body.id)?.({ id: body.id, result: body.bench === 'consent.answers' ? { confirmed: 1, cancelled: 2, others: 0, armed: false } : { armed: true } }))
          },
          on: (_: string, listener: (reply: unknown) => void) => listeners.push(listener),
        },
      },
    })
    await desktop.armConsent()
    expect(await desktop.consentAnswers()).toEqual({ confirmed: 1, cancelled: 2, others: 0, armed: false })
    expect(sent).toEqual([{ id: 1, bench: 'consent.arm' }, { id: 2, bench: 'consent.answers' }])
  })
})

/**
 * A made-up desktop that answers the calls pairing makes, as the app would: the invitation, the request of the phone once
 * it has paired, and its own record of what each device may do.
 */
function madeUpDesktop({ askedFor = 'inv-1', recorded = 'full' }: { askedFor?: string; recorded?: string } = {}) {
  const calls: [string, any][] = []
  const state = { on: false, asked: false, devices: [{ device: 'laptop', kind: 'computer', level: 'full' }] as any[] }
  return {
    calls, state,
    async request(method: string, params: any) {
      calls.push([method, params])
      if (method === 'netEngine.enable') state.on = true
      if (method === 'netEngine.status') return { on: state.on, approvals: state.asked ? [{ request: 'req-1', invitation: askedFor, name: 'Pixel', device: 'ab12', kind: 'direct', decision: 'pending' }] : [] }
      if (method === 'netEngine.invite') return { invitation: 'inv-1', way: 'lan', address: '192.168.5.20:47210', addresses: [], code: 'ABCD-EFGH-JKLM' }
      if (method === 'netEngine.approve') state.devices.push({ device: 'phone-1', kind: 'phone', level: recorded })
      if (method === 'deviceAccess.list') return { devices: state.devices, tickable: [] }
      if (method === 'deviceAccess.set') Object.assign(state.devices.find((one) => one.device === params.device), { level: params.level })
      return {}
    },
  }
}

describe('pairing the phone with the desktop', () => {
  it('reads the address the desktop gives', () => {
    expect(addressOf('192.168.5.20:47210')).toEqual({ host: '192.168.5.20', port: 47210 })
    expect(addressOf('[fe80::1]:47210')).toEqual({ host: 'fe80::1', port: 47210 })
    expect(() => addressOf('')).toThrow(/no address to pair with/)
    expect(() => addressOf('host:0')).toThrow(/no address/)
  })

  it('turns networking on and waits until the desktop says so', async () => {
    const desktop = madeUpDesktop()
    await turnOnNetworking(desktop)
    expect(desktop.calls.map(([method]) => method)).toEqual(['netEngine.enable', 'netEngine.status'])
  })

  it('pairs through the proxy with the invitation code, and lets the phone in with Full once it asks', async () => {
    const desktop = madeUpDesktop()
    const targets: unknown[] = []
    const phone = { async pairWithIp({ port, code }: { port: number; code: string }) { expect([port, code]).toEqual([5555, 'ABCD-EFGH-JKLM']); desktop.state.asked = true } }
    const { row, invitation, proxy } = await pairPhone({ desktop, phone, proxyFor: async (target: unknown) => (targets.push(target), { port: 5555 }), ms: 2000 })
    expect(targets).toEqual([{ host: '192.168.5.20', port: 47210 }])
    expect([row.device, row.level, invitation, proxy.port]).toEqual(['phone-1', 'full', 'inv-1', 5555])
    expect(desktop.calls.find(([method]) => method === 'netEngine.approve')![1]).toEqual({ request: 'req-1', yes: true, access: { level: 'full' } })
  })

  it('lets nothing in that asked on another invitation', async () => {
    const desktop = madeUpDesktop({ askedFor: 'someone-else' })
    const phone = { async pairWithIp() { desktop.state.asked = true } }
    await expect(pairPhone({ desktop, phone, proxyFor: async () => ({ port: 1 }), ms: 600 })).rejects.toThrow(/asked to let the phone in: not within/)
    expect(desktop.calls.some(([method]) => method === 'netEngine.approve')).toBe(false)
  })

  it('fails when the desktop records less than Full', async () => {
    const desktop = madeUpDesktop({ recorded: 'read' })
    const phone = { async pairWithIp() { desktop.state.asked = true } }
    await expect(pairPhone({ desktop, phone, proxyFor: async () => ({ port: 1 }), ms: 2000 })).rejects.toThrow(/records the phone as read, not full/)
  })

  it('fails when the phone could not pair, after letting it in', async () => {
    const desktop = madeUpDesktop()
    const phone = { async pairWithIp() { desktop.state.asked = true; await new Promise((done) => setTimeout(done, 300)); throw new Error('pairing failed on the phone') } }
    await expect(pairPhone({ desktop, phone, proxyFor: async () => ({ port: 1 }), ms: 2000 })).rejects.toThrow(/pairing failed on the phone/)
  })

  it("takes Full away and gives it back, as the desktop's own record says", async () => {
    const desktop = madeUpDesktop()
    desktop.state.devices.push({ device: 'phone-1', kind: 'phone', level: 'full' })
    expect((await setPhoneAccess({ desktop, device: 'phone-1', level: 'read' })).level).toBe('read')
    expect((await setPhoneAccess({ desktop, device: 'phone-1', level: 'full' })).level).toBe('full')
    expect(desktop.calls.filter(([method]) => method === 'deviceAccess.set').map(([, params]) => params)).toEqual([
      { device: 'phone-1', level: 'read', confirmed: true }, { device: 'phone-1', level: 'full', confirmed: true },
    ])
  })

  it('fails when the desktop does not take the change', async () => {
    const desktop = madeUpDesktop()
    desktop.state.devices.push({ device: 'phone-1', kind: 'phone', level: 'full' })
    const stubborn = { ...desktop, request: async (method: string, params: any) => (method === 'deviceAccess.set' ? {} : desktop.request(method, params)) }
    await expect(setPhoneAccess({ desktop: stubborn, device: 'phone-1', level: 'read', ms: 500 })).rejects.toThrow(/as read: not within/)
  })

  it('runs the desktop with the networking helper and with Plus turned off', () => {
    const desktop = new Desktop({ home: folder(), log: () => {}, net: { helper: '/builds/mousse-helper' } }) as any
    expect(desktop.env).toMatchObject({ MOUSSE_NET_HELPER: '/builds/mousse-helper', MOUSSE_NET_PLUS_URL: 'off', MOUSSE_NET_QUIC: '0', MOUSSE_NET_ENGINE_INSECURE_FILE_KEY: '1' })
    const plain = new Desktop({ home: folder(), log: () => {} }) as any
    expect(plain.env.MOUSSE_NET_HELPER).toBeUndefined()
  })
})

describe('what the joint check may run', () => {
  const bot = { name: 'confirm', kind: 'bot', steps: [['phone.ask'], ['computer.requests', { count: 1 }], ['computer.system-check', { yes: true }], ['computer.add'], ['server.bots', { count: 1 }]] }
  const privately = { name: 'private-start', kind: 'private', steps: [['people.private', { who: 'b', conversations: 1 }], ['server.private', { conversations: 1, messages: 2 }]] }
  const approval = { name: 'approval-ok', kind: 'approval', steps: [['people.ask-bot', { who: 'b', as: 'r1' }], ['phone.decide', { yes: true }], ['phone.system-check', { yes: true }], ['computer.runs', { ref: 'r1', count: 1 }]] }
  const world = {
    phone: { confirmSystem: async () => 'none' },
    people: { b: { privateConversations: async () => [], privateUnread: async () => 0, askBot: async () => ({}) } },
    server: { bots: () => [], private: () => ({}), privateMessages: () => [] },
    computer: { requests: lacking('no route'), answerSystemCheck: () => {}, pressAdd: lacking('no route'), runs: lacking('no journal') },
    phoneAsOwner: lacking("the phone is not the bot owner's device"),
  }

  it('names every desktop route a bot scenario lacks, and every part of the bench that is not there', () => {
    expect(notOffered(bot, { routes: [] }, world)).toEqual([
      ...PHONE_ROUTES.map((call) => `the desktop routes no ${call} for a paired phone (${ROUTES_FILE})`),
      "phoneAsOwner: the phone is not the bot owner's device", 'computer.requests: no route', 'computer.pressAdd: no route',
    ])
  })

  it('names every Group call a private or approval scenario lacks', () => {
    expect(notOffered(privately, { features: ['groups.private.list'] }, world)).toEqual(PRIVATE_CALLS.filter((call) => call !== 'groups.private.list').map((call) => `the Group offers no ${call}`))
    expect(notOffered(approval, { features: [] }, world)).toEqual([...APPROVAL_CALLS.map((call) => `the Group offers no ${call}`), 'computer.runs: no journal'])
  })

  it('says why the Group offers nothing when its list could not be read', () => {
    expect(notOffered(approval, { features: [], featuresProblem: 'unsupported' }, world)[0]).toBe('the Group offers no groups.requests.list (groups.features: unsupported)')
  })

  it('names a member the world does not have', () => {
    const asks = { name: 'x', kind: 'private', steps: [['people.private', { who: 'z' }]] }
    expect(notOffered(asks, { features: PRIVATE_CALLS }, world)).toEqual(['the bench has no people.z.privateConversations', 'the bench has no people.z.privateUnread'])
  })

  it('lets a scenario run only when everything it uses is there', () => {
    expect(notOffered(privately, { features: PRIVATE_CALLS }, world)).toEqual([])
    expect(notOffered({ ...bot, steps: [['server.bots', { count: 0 }]] }, { routes: PHONE_ROUTES }, { ...world, phoneAsOwner: () => {} })).toEqual([])
    expect(notOffered({ ...bot, steps: [['server.bots', { count: 0 }]] }, { routes: PHONE_ROUTES }, world)).toEqual(["phoneAsOwner: the phone is not the bot owner's device"])
  })

  it('a lacking part fails when it is called all the same, and says so', async () => {
    await expect(lacking('no route')()).rejects.toThrow('not offered yet: no route')
  })
})

/** A space's database with the tables the joint check reads, as the server writes them. */
function space(rows: (db: DatabaseSync) => void) {
  const data = folder()
  const group = 'aa'.repeat(16)
  mkdirSync(join(data, 'spaces', group), { recursive: true })
  const db = new DatabaseSync(join(data, 'spaces', group, 'space.sqlite'))
  db.exec(`CREATE TABLE members (id BLOB PRIMARY KEY, display TEXT, role TEXT, active INTEGER DEFAULT 1);
    CREATE TABLE devices (id BLOB PRIMARY KEY, member_id BLOB, pub BLOB, revoked INTEGER DEFAULT 0);
    CREATE TABLE bots (id BLOB PRIMARY KEY, name TEXT, pub BLOB, owner BLOB, runner BLOB, enabled INTEGER DEFAULT 1);
    CREATE VIEW active_bots AS SELECT b.* FROM bots b JOIN devices d ON d.id=b.runner JOIN members m ON m.id=b.owner WHERE b.enabled AND m.active AND NOT d.revoked;
    CREATE TABLE channel_bots (channel_id BLOB, bot_id BLOB);`)
  rows(db)
  db.close()
  return { data, group }
}
const blob = (hex: string) => Buffer.from(hex, 'hex')

describe("what the server holds, read from its own files", () => {
  const [owner, other, device, channel, elsewhere] = ['01', '02', '03', '04', '05'].map((b) => b.repeat(16))
  it("counts the person's active bots in the channel, and no one else's", () => {
    const { data, group } = space((db) => {
      db.prepare('INSERT INTO members VALUES (?, ?, ?, 1)').run(blob(owner), 'Mina', 'owner')
      db.prepare('INSERT INTO members VALUES (?, ?, ?, 1)').run(blob(other), 'Bea', 'member')
      db.prepare('INSERT INTO devices VALUES (?, ?, ?, 0)').run(blob(device), blob(owner), blob('04'))
      const bot = (id: string, name: string, by: string, enabled = 1) => db.prepare('INSERT INTO bots VALUES (?, ?, ?, ?, ?, ?)').run(blob(id), name, blob(id), blob(by), blob(device), enabled)
      bot('11'.repeat(16), 'Researcher', owner)
      bot('12'.repeat(16), 'Off', owner, 0)
      bot('13'.repeat(16), 'Hers', other)
      bot('14'.repeat(16), 'Elsewhere', owner)
      for (const [id, where] of [['11', channel], ['12', channel], ['13', channel], ['14', elsewhere]]) db.prepare('INSERT INTO channel_bots VALUES (?, ?)').run(blob(where), blob(id.repeat(16)))
    })
    expect(serverBots(data, group, channel, owner)).toEqual([{ botId: '11'.repeat(16), name: 'Researcher' }])
  })

  it('counts no private conversation or role where the server has made no table for them yet', () => {
    const { data, group } = space(() => {})
    expect(serverPrivate(data, group, channel)).toEqual({ conversations: 0, messages: 0 })
    expect(serverRoles(data, group)).toEqual([])
  })

  it("counts the channel's private conversations and their messages, and the Group's roles", () => {
    const { data, group } = space((db) => {
      db.exec('CREATE TABLE private_conversations (id BLOB PRIMARY KEY, channel BLOB); CREATE TABLE private_messages (conversation BLOB, seq INTEGER); CREATE TABLE roles (id BLOB, name TEXT)')
      db.prepare('INSERT INTO private_conversations VALUES (?, ?)').run(blob('21'.repeat(16)), blob(channel))
      db.prepare('INSERT INTO private_conversations VALUES (?, ?)').run(blob('22'.repeat(16)), blob(elsewhere))
      for (const [conversation, seq] of [['21', 1], ['21', 2], ['22', 1]] as const) db.prepare('INSERT INTO private_messages VALUES (?, ?)').run(blob(conversation.repeat(16)), seq)
      db.prepare('INSERT INTO roles VALUES (?, ?)').run(blob('31'.repeat(16)), 'Joint readers')
    })
    expect(serverPrivate(data, group, channel)).toEqual({ conversations: 1, messages: 2 })
    expect(serverRoles(data, group)).toEqual(['Joint readers'])
  })

  it("gives the channel's private messages by the ID the server holds, each once, in order, and none of another channel", () => {
    const { data, group } = space((db) => {
      db.exec('CREATE TABLE private_conversations (id BLOB PRIMARY KEY, channel BLOB); CREATE TABLE private_messages (conversation BLOB, seq INTEGER, id BLOB)')
      db.prepare('INSERT INTO private_conversations VALUES (?, ?)').run(blob('21'.repeat(16)), blob(channel))
      db.prepare('INSERT INTO private_conversations VALUES (?, ?)').run(blob('22'.repeat(16)), blob(elsewhere))
      for (const [conversation, seq, id] of [['21', 2, 'b2'], ['21', 1, 'a1'], ['22', 1, 'c3']] as const) db.prepare('INSERT INTO private_messages VALUES (?, ?, ?)').run(blob(conversation.repeat(16)), seq, blob(id.repeat(16)))
    })
    expect(serverPrivateMessages(data, group, channel)).toEqual([{ messageId: 'a1'.repeat(16) }, { messageId: 'b2'.repeat(16) }])
  })

  it('reads no private message where the server has made no table yet', () => {
    const { data, group } = space(() => {})
    expect(serverPrivateMessages(data, group, channel)).toEqual([])
  })
})

describe('what is offered, read where it is decided', () => {
  it("takes the routes from the desktop's own table, the Group's calls from a member and the desktop's own list", async () => {
    const checkout = folder()
    mkdirSync(join(checkout, 'src/shared/bridge'), { recursive: true })
    writeFileSync(join(checkout, 'src/shared/bridge/routed.ts'), "export const ROUTED_METHODS = { 'groups.phone.personal.list': read(), 'threads.get': read() }")
    const member = { place: async () => ({ groupId: 'g1', channelId: 'c1' }), request: async (op: string, input: any) => (expect([op, input]).toEqual(['groups.features', { groupId: 'g1' }]), { methods: ['groups.features', 'groups.private.list'] }) }
    const desktop = { request: async () => ({ capabilities: ['groups.roles.save'] }) }
    expect(await readOffers({ checkout, desktop, member })).toEqual({ routes: ['groups.phone.personal.list'], features: ['groups.features', 'groups.private.list'], featuresProblem: undefined, desktopCalls: ['groups.roles.save'] })
  })

  it('offers nothing of the Group when a member cannot read its list, and says why', async () => {
    const member = { place: async () => ({ groupId: 'g1' }), request: async () => { throw new Error('the native client answered groups.features with unsupported') } }
    const offers = await readOffers({ checkout: folder(), desktop: { request: async () => { throw new Error('no') } }, member })
    expect(offers).toMatchObject({ routes: [], features: [], desktopCalls: [] })
    expect(offers.featuresProblem).toMatch(/unsupported/)
  })
})

describe('a member on their own client', () => {
  it('does not report a partial delivery when access changes between listing and opening', async () => {
    const opened: string[] = []
    const revoked = Object.assign(new Error('read access changed'), { code: 'readers_changed' })
    const bea = person('Bea', {
      place: async () => ({ groupId: 'g1', channelId: 'c1' }),
      request: async (op: string, input: { conversationId: string }) => {
        if (op === 'groups.private.list') return { conversations: [{ conversationId: 'p1' }, { conversationId: 'p2' }] }
        if (op !== 'groups.private.open') throw new Error(op)
        opened.push(input.conversationId)
        if (input.conversationId === 'p2') throw revoked
        return {
          conversationId: 'p1', audienceVersion: 1, excludedThrough: '0',
          page: { groupId: 'g1', channelId: 'c1', head: '1', messages: [{ sequence: '1', memberId: 'jo', messageId: 'm1', text: 'Lunch at noon' }] }
        }
      },
    })
    await expect(bea.privateConversations()).rejects.toBe(revoked)
    expect(opened).toEqual(['p1', 'p2'])
    await expect(bea.privateSend({ conversationId: 'p1', text: 'Noon works' })).rejects.toThrow('before replying')
  })

  it.each(['unavailable', 'readers_changed'])('does not turn %s into a successful or repeated private reply', async code => {
    const attempts: unknown[] = []
    const failure = Object.assign(new Error('no confirmation'), { code })
    const bea = person('Bea', {
      place: async () => ({ groupId: 'g1', channelId: 'c1' }),
      request: async (op: string, input: unknown) => {
        if (op === 'groups.private.list') return { conversations: [{ conversationId: 'p1' }] }
        if (op === 'groups.private.open') return {
          conversationId: 'p1', audienceVersion: 7, page: { groupId: 'g1', channelId: 'c1', messages: [] }
        }
        if (op !== 'groups.private.send') throw new Error(op)
        attempts.push(input)
        throw failure
      },
    })
    await bea.privateConversations()
    await expect(bea.privateSend({ conversationId: 'p1', text: 'Noon works' })).rejects.toBe(failure)
    await expect(bea.privateSend({ conversationId: 'p1', text: 'Noon works' })).rejects.toThrow('before replying')
    expect(attempts).toEqual([expect.objectContaining({
      groupId: 'g1', conversationId: 'p1', audienceVersion: 7, text: 'Noon works', clientMessageId: expect.stringMatching(/^[a-f0-9]{32}$/),
    })])
  })

  it('drops an older read and sends only against the audience seen on the newer page', async () => {
    let finish!: () => void
    const held = new Promise<void>(resolve => { finish = resolve })
    let opened!: () => void
    const started = new Promise<void>(resolve => { opened = resolve })
    let version = 0
    const sent: number[] = []
    const bea = person('Bea', {
      place: async () => ({ groupId: 'g1', channelId: 'c1' }),
      request: async (op: string, input: any) => {
        if (op === 'groups.private.list') return { conversations: [{ conversationId: 'p1' }] }
        if (op === 'groups.private.send') {
          sent.push(input.audienceVersion)
          return { intent: 'send', conversationId: 'p1', receipt: { groupId: 'g1', channelId: 'c1', clientMessageId: input.clientMessageId, messageId: 'm2', sequence: '2' } }
        }
        const audienceVersion = ++version
        if (audienceVersion === 1) {
          opened()
          await held
        }
        return { conversationId: 'p1', audienceVersion, page: { groupId: 'g1', channelId: 'c1', messages: [] } }
      },
    })
    const prior = bea.privateConversations()
    await started
    await bea.privateConversations()
    finish()
    await expect(prior).rejects.toThrow('newer private read')
    await bea.privateSend({ conversationId: 'p1', text: 'Noon works' })
    expect(sent).toEqual([2])
  })

  it("gives the private send's receipt from the client's real answer, and refuses an answer without one for this message", async () => {
    const page = { conversationId: 'p1', audienceVersion: 1, page: { groupId: 'g1', channelId: 'c1', messages: [] } }
    const answering = (answer: (input: any) => unknown) => person('Bea', {
      place: async () => ({ groupId: 'g1', channelId: 'c1' }),
      request: async (op: string, input: any) => (op === 'groups.private.list' ? { conversations: [{ conversationId: 'p1' }] } : op === 'groups.private.open' ? page : answer(input)),
    })
    const real = answering((input) => ({ intent: 'send', conversationId: 'p1', receipt: { groupId: 'g1', channelId: 'c1', clientMessageId: input.clientMessageId, messageId: 'm2', sequence: '2' } }))
    await real.privateConversations()
    const receipt = await real.privateSend({ conversationId: 'p1', text: 'Noon works' })
    expect(receipt).toMatchObject({ groupId: 'g1', channelId: 'c1', messageId: 'm2', sequence: '2' })
    for (const answer of [
      () => ({ messageId: 'm2' }),
      () => ({ intent: 'send', conversationId: 'p1' }),
      () => ({ intent: 'send', conversationId: 'p1', receipt: { groupId: 'g1', channelId: 'c1', clientMessageId: 'another', messageId: 'm2', sequence: '2' } }),
      (input: any) => ({ intent: 'send', conversationId: 'p1', receipt: { groupId: 'g1', channelId: 'c9', clientMessageId: input.clientMessageId, messageId: 'm2', sequence: '2' } }),
      () => undefined,
    ]) {
      const bea = answering(answer)
      await bea.privateConversations()
      await expect(bea.privateSend({ conversationId: 'p1', text: 'Noon works' })).rejects.toThrow('no receipt for this message')
    }
  })

  it('lists their private conversations with the messages in each, as their client gives them', async () => {
    const asked: [string, any][] = []
    const device = {
      place: async () => ({ groupId: 'g1', channelId: 'c1' }),
      request: async (op: string, input: any) => {
        asked.push([op, input])
        if (op === 'groups.private.list') return { conversations: [{ conversationId: 'p1', unread: 2 }] }
        return { conversationId: 'p1', audienceVersion: 3, page: {
          groupId: 'g1', channelId: 'c1', messages: [{ text: 'Lunch at noon', messageId: 'm1' }],
        } }
      },
    }
    const bea = person('Bea', device)
    expect(await bea.privateConversations()).toEqual([{ conversationId: 'p1', audienceVersion: 3, messages: [{ messageId: 'm1', text: 'Lunch at noon' }] }])
    expect(await bea.privateUnread()).toBe(2)
    expect(asked.slice(0, 2)).toEqual([['groups.private.list', { groupId: 'g1', channelId: 'c1' }], ['groups.private.open', { groupId: 'g1', conversationId: 'p1' }]])
  })
})

describe('a joint run', () => {
  const scenarios = [{ name: 'confirm', kind: 'bot', steps: [] }, { name: 'private-start', kind: 'private', steps: [] }]

  it('keeps permission-loss checks unrun when private calls exist but the bench cannot remove members', async () => {
    const names = ['private-phone-removed', 'private-other-removed']
    const half = {
      SCENARIOS: names.map((name, i) => ({ name, kind: 'private', steps: [['admin.remove', { who: i ? 'b' : 'phone' }]] })),
      runScenario: async () => { throw new Error('removal should be unavailable') },
    }
    const world = { offers: { features: PRIVATE_CALLS }, admin: { removeMember: lacking('no member removal') } }
    const report = { steps: [], unmet: [] }
    const results = await runScenarios({ names, half, world, report, say: () => {} } as any)
    expect(results).toEqual(names.map(name => ({
      name, result: 'not offered yet', missing: ['admin.removeMember: no member removal'],
    })))
    expect(report.unmet).toHaveLength(2)
  })

  it('runs pair-and-talk and every scenario, or only the one named', () => {
    expect(chosen(scenarios)).toEqual([BASIC, 'confirm', 'private-start'])
    expect(chosen(scenarios, 'private-start')).toEqual(['private-start'])
    expect(chosen(scenarios, BASIC)).toEqual([BASIC])
    expect(chosen(scenarios, 'private-start, pair-and-talk,private-start')).toEqual(['private-start', BASIC])
    expect(() => chosen(scenarios, 'nope')).toThrow(/--only takes one or more of pair-and-talk, confirm, private-start, separated by commas \(not nope\)/)
    expect(() => chosen(scenarios, ' , ')).toThrow(/--only takes one or more/)
  })

  it('needs the phone half of a mousse-client checkout', async () => {
    await expect(phoneHalf(undefined)).rejects.toThrow(/--phone <mousse-client checkout>/)
    await expect(phoneHalf(folder())).rejects.toThrow(/has no scripts\/joint-check\/steps.mjs, scripts\/joint-check\/fault-proxy.mjs/)
  })

  it('loads the phone half from that checkout', async () => {
    const checkout = folder()
    const files: Record<string, string> = {
      [PHONE_HALF[0]]: "export const SCENARIOS = [{ name: 'confirm' }]; export const runScenario = () => 'ran'; export const SIMULATED = ['x']",
      [PHONE_HALF[1]]: 'export class FaultProxy {}',
      [PHONE_HALF[2]]: 'export const jointPhone = (Base) => class extends Base {}',
    }
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(join(checkout, file, '..'), { recursive: true })
      writeFileSync(join(checkout, file), text)
    }
    const half = await phoneHalf(checkout)
    expect(half.SCENARIOS).toEqual([{ name: 'confirm' }])
    expect(typeof half.FaultProxy).toBe('function')
    expect(typeof half.jointPhone).toBe('function')
  })

  it('runs what is offered, names what is not, and never counts that as passed', async () => {
    const ran: string[] = []
    const half = {
      SCENARIOS: [
        { name: 'confirm', kind: 'bot', steps: [] },
        { name: 'private-start', kind: 'private', steps: [] },
        { name: 'breaks', kind: 'private', steps: [] },
      ],
      async runScenario(_: unknown, scenario: { name: string }) {
        ran.push(scenario.name)
        if (scenario.name === 'breaks') throw new Error('the server held 2 messages, not 1')
      },
    }
    const report: any = { steps: [], unmet: [] }
    const world = { offers: { routes: [], features: PRIVATE_CALLS } }
    await expect(runScenarios({ names: ['confirm', 'private-start', 'breaks'], half, world, report, say: () => {} } as any)).rejects.toThrow(/1 scenario\(s\) failed: breaks \(the server held 2 messages, not 1\)/)
    expect(ran).toEqual(['private-start', 'breaks'])
    expect(report.scenarios.map((one: any) => [one.name, one.result])).toEqual([['confirm', 'not offered yet'], ['private-start', 'passed'], ['breaks', 'failed']])
    expect(report.unmet).toEqual([notOfferedYet('confirm', report.scenarios[0].missing)])
    expect(report.unmet[0].message).toContain('groups.phone.personal.add')
  })

  it('reports each step of a scenario and lets a failed one end only its scenario', async () => {
    const report: any = { steps: [] }
    const lines: string[] = []
    const reporter = scenarioReport(report, (line: string) => lines.push(line))
    expect(await reporter.step('one', 'phone screen', async () => 7)).toBe(7)
    await expect(reporter.step('two', 'server record', async () => { throw new Error('missing') })).rejects.toThrow('missing')
    expect(report.steps.map((one: any) => [one.name, one.ok, one.problem])).toEqual([['one', true, undefined], ['two', false, 'missing']])
    expect(lines[1]).toMatch(/^FAIL .* two \[server record\]$/)
  })

  it('says how each scenario ended, and that one not offered yet keeps the run from passing', () => {
    const lines = jointSummary({ result: 'failed', problem: 'see unmet', seconds: 1, server: 'private', messages: 2 }, [
      { name: BASIC, result: 'passed' }, { name: 'confirm', result: 'not offered yet', missing: ['the desktop routes no groups.phone.personal.add'] },
    ])
    expect(lines).toEqual([
      'FAILED: see unmet',
      'PASSED          pair-and-talk',
      'NOT OFFERED YET confirm: the desktop routes no groups.phone.personal.add',
      'A scenario that is not offered yet was not run, and the run does not count as passed.',
    ])
  })

  it('is a command of the bench, which refuses what it does not take with status 2', () => {
    const bench = join(import.meta.dirname, '../scripts/groups-bench.mjs')
    const help = spawnSync(process.execPath, [bench, '--help'], { encoding: 'utf8' })
    expect(help.stdout).toContain('node scripts/groups-bench.mjs joint --phone <mousse-client checkout> [--only <scenario>[,<scenario>...]]')
    const wrong = spawnSync(process.execPath, [bench, 'joint', '--sends'], { encoding: 'utf8' })
    expect(wrong.status).toBe(2)
  })
})

it('takes the routes only an owner\'s phone gets from where the desktop declares them', async () => {
  const checkout = folder()
  mkdirSync(join(checkout, 'src/shared/bridge'), { recursive: true })
  writeFileSync(join(checkout, 'src/shared/bridge/phoneGroups.ts'), "export const PHONE_GROUP_METHODS = ['groups.phone.personal.list', 'groups.phone.personal.add', 'groups.phone.personal.status'] as const")
  const member = { place: async () => ({ groupId: 'g1' }), request: async () => ({ methods: [] }) }
  expect((await readOffers({ checkout, desktop: { request: async () => ({}) }, member })).routes).toEqual(PHONE_ROUTES)
})

describe('the Group made by the desktop app', () => {
  it("reads the owner key Mina's client keeps for the Group it created, and nothing else", () => {
    const client = folder()
    const db = new DatabaseSync(join(client, 'client.sqlite'))
    db.exec('CREATE TABLE creations (op_id TEXT, request TEXT, secret BLOB, state TEXT, destination TEXT, grp BLOB)')
    const group = 'ab'.repeat(16)
    db.prepare("INSERT INTO creations VALUES ('op1', '{}', ?, 'created', 'd', ?)").run(Buffer.alloc(32, 7), Buffer.from(group, 'hex'))
    db.prepare("INSERT INTO creations VALUES ('op2', '{}', ?, 'new', 'd', NULL)").run(Buffer.alloc(32, 9))
    db.close()
    expect(ownerKeyOf(client, group)).toEqual(Buffer.alloc(32, 7))
    expect(() => ownerKeyOf(client, 'cd'.repeat(16))).toThrow(/keeps no owner key/)
  })

  it('starts the server to pair with its creator by a setup link and code, and reads them', async () => {
    const at = folder()
    const server = new Server({ binary: '/bin/false', folder: at, log: () => {} }) as any
    Object.assign(server, { address: '127.0.0.1:4433', pairCreator: true })
    const command = await server.command()
    expect(command.at(-1)).toBe('@' + join(at, 'creator'))
    expect(command.slice(0, 3)).toEqual(['serve', join(at, 'data'), '127.0.0.1:4433'])
    writeFileSync(join(at, 'creator.code'), 'mousse-spaces://setup/abc\n123456\n')
    expect(await server.creatorCode(1000)).toEqual({ link: 'mousse-spaces://setup/abc', code: '123456' })
  })

  it('gives up when the server writes no setup code', async () => {
    const server = new Server({ binary: '/bin/false', folder: folder(), log: () => {} }) as any
    await expect(server.creatorCode(300)).rejects.toThrow(/setup link and code for its creator: not within/)
  })
})

describe('a private scenario needs the server\'s message IDs', () => {
  it('is not offered without them', () => {
    const privately = { name: 'private-start', kind: 'private', steps: [['server.private', { conversations: 1, messages: 1 }]] }
    expect(notOffered(privately, { features: PRIVATE_CALLS }, { server: { private: () => ({}) } })).toEqual(['the bench has no server.privateMessages'])
  })
})

it('counts no Group on a server that has made no folder for them yet, and those it has', () => {
  const data = folder()
  expect(groupsOn(data)).toEqual([])
  mkdirSync(join(data, 'spaces', 'ab'.repeat(16)), { recursive: true })
  mkdirSync(join(data, 'spaces', 'not-a-group'), { recursive: true })
  expect(groupsOn(data)).toEqual(['ab'.repeat(16)])
})

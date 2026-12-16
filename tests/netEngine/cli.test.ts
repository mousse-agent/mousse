/**
 * `mousse-cli net-engine` (Phase 1b M12, design §8): what each command line asks for before anything connects; the
 * commands run against a profile's real local methods (invite answered from the terminal, devices, status, remove,
 * a 1b method this service does not have yet); the Send link join's terminal-only code; the code-free link's id,
 * compared at the terminal even with --yes; and
 * `mousse-cli net-engine ssh`, which another computer runs over SSH: the marker first, a bounded request, and never
 * starting the service.
 */
import { PassThrough } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  executeNetEngineCommand,
  netEngineFailure,
  resetProfile,
  prepareNetEngineCommand,
  type NetEngineCliClient,
  type NetEngineCliIO
} from '../../src/cli/commands/netEngine'
import { runNetEngineSsh } from '../../src/cli/commands/netEngineSsh'
import { parseArgs } from '../../src/cli/parseArgs'
import { ENGINE_LIMIT_DEFAULTS, readEngineLimits } from '../../src/mms/netEngine/limits'
import type { NetEngineStatus } from '../../src/shared/netEngine/local'
import { eventually, Fabric, rowFor, type Computer } from './checks/harness'

/** A ticket as the helper writes one: a CBOR map {1: 1, 2: kind, 3: host, 4: invitation, 7: routes}. */
function ticket(kind: number, routes: string[]): string {
  const head = (major: number, value: number): Buffer =>
    value < 24 ? Buffer.from([(major << 5) | value]) : Buffer.from([(major << 5) | 24, value])
  const bytes = (value: Buffer): Buffer => Buffer.concat([head(2, value.byteLength), value])
  const text = (value: string): Buffer => Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)])
  const encoded = Buffer.concat([
    head(5, 5),
    head(0, 1), head(0, 1),
    head(0, 2), head(0, kind),
    head(0, 3), bytes(Buffer.alloc(32, 4)),
    head(0, 4), bytes(Buffer.alloc(16, 9)),
    head(0, 7), head(4, routes.length), ...routes.map(text)
  ]).toString('base64url')
  return `mousse://pair?n=Studio#${encoded}`
}

const LINK = ticket(2, ['tcp://192.168.1.5:7000', 'tcp://100.101.1.2:7000', 'wss://x.example/mousse-net/1', 'ws://127.0.0.1:9/mousse-net/1'])
const SELECTOR = 'abcdefghijklmnopqrstuvwxyz'

const prepare = (...argv: string[]) => prepareNetEngineCommand(parseArgs(['net-engine', ...argv]))

describe('net-engine command lines', () => {
  it.each([
    [['status'], { kind: 'status' }],
    [['devices'], { kind: 'devices' }],
    [['invite'], { kind: 'invite' }],
    [['join', LINK, '--yes'], { kind: 'join', ticket: LINK, yes: true, both: false }],
    [['join', '--both', LINK], { kind: 'join', ticket: LINK, yes: false, both: true }],
    // A code-free link (kind 1), as invite and Let a device in make it: joined after its id is compared.
    [['join', ticket(1, ['tcp://192.168.1.5:7000'])], { kind: 'join', ticket: ticket(1, ['tcp://192.168.1.5:7000']), yes: false, both: false }],
    [['remove', 'Studio'], { kind: 'remove', device: 'Studio' }],
    [['reset', '--yes'], { kind: 'reset' }],
    [['addresses', 'Studio', 'tcp://203.0.113.7:7443', 'ssh://me@box'], { kind: 'addresses', device: 'Studio', routes: ['tcp://203.0.113.7:7443', 'ssh://me@box'] }],
    [['addresses', 'Studio'], { kind: 'addresses', device: 'Studio', routes: [] }],
    [
      ['routes', '--lan', 'off', '--public', '203.0.113.7:7443', '--tunnel', 'https://Box.example/', '--port', '47100', '--test'],
      { kind: 'routes', test: true, config: { lan: false, public: ['tcp://203.0.113.7:7443'], tunnels: ['wss://box.example/mousse-net/1'], port: 47100 } }
    ],
    [['routes', '--public', 'none'], { kind: 'routes', test: false, config: { public: [] } }],
    [['ssh'], { kind: 'ssh-remote' }],
    [['ssh', 'add', 'me@box', '--profile', SELECTOR], { kind: 'ssh-add', target: 'me@box', selector: SELECTOR }],
    [['ssh', 'add', 'box', '--new', 'Work', '--local-profile', 'p1'], { kind: 'ssh-add', target: 'box', newLabel: 'Work', localProfile: 'p1' }]
  ])('%j', (argv, expected) => {
    expect(prepare(...argv)).toEqual(expected)
  })

  it.each([
    [['frobnicate'], /Unknown net-engine command/],
    [['status', 'extra'], /takes no arguments/],
    [['join'], /one link/],
    [['join', 'not a link'], /damaged/],
    [['remove'], /one device/],
    // A new identity can't be undone: it needs --yes.
    [['reset'], /new identity, and every other device must pair with it again.*--yes/],
    [['reset', 'now', '--yes'], /takes no arguments/],
    // A mistyped flag would reset a profile it didn't name (R6).
    [['reset', '--profiel', 'copy', '--yes'], /takes only --profile and --yes, not --profiel/],
    [['routes', '--lan', 'maybe'], /on or off/],
    [['routes', '--port', '70000'], /port number/],
    [['routes', '--tunnel', 'http://box.example'], /https:\/\//],
    [['ssh', 'add', '-oProxyCommand=x'], /user@host/],
    [['ssh', 'add', 'me@box', '--profile', 'Default'], /selector/],
    [['ssh', 'add', 'me@box', '--profile', SELECTOR, '--new', 'Work'], /not both/],
    [['ssh', 'list'], /add <target>/]
  ])('%j is refused', (argv, message) => {
    expect(() => prepare(...argv)).toThrow(message)
  })
})

/** A terminal for one command: what it printed, and answers typed in turn. */
function terminal(answers: Array<string | (() => string | undefined)> = [], tty = true) {
  const emitted: Array<{ value: any; text: string }> = []
  const said: string[] = []
  const asked: string[] = []
  const interrupt = new AbortController()
  const io: NetEngineCliIO = {
    emit: (value, text) => emitted.push({ value, text }),
    say: (text) => said.push(text),
    tty,
    ask: async (question) => {
      asked.push(question)
      const next = answers.shift()
      return typeof next === 'function' ? next() : next
    },
    changed: (signal) =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, 20)
        signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true })
      }),
    interrupted: interrupt.signal
  }
  return { io, emitted, said, asked, interrupt }
}

describe('net-engine through a profile\'s local methods', () => {
  const fabric = new Fabric()
  let owner: Computer
  let caller: Computer
  const cli = (on: Computer): NetEngineCliClient => ({ request: (method, params) => on.dispatch(method, params ?? {}, true) })
  beforeAll(async () => {
    owner = await fabric.computer('owner')
    caller = await fabric.computer('caller')
  }, 120_000)
  afterAll(() => fabric.close(), 120_000)

  it('invite shows a code, asks at the terminal when a computer asks to join, and ends once it joined', async () => {
    const term = terminal(['y'])
    const inviting = executeNetEngineCommand({ kind: 'invite', link: false }, cli(owner), term.io)
    await eventually(() => expect(term.emitted).toHaveLength(1))
    const { uri } = term.emitted[0]!.value
    // The other computer scans it with Use another computer.
    const joined = await caller.dispatch('netEngine.join', { ticket: uri }, true)
    expect(await inviting).toBe(0)
    expect(term.asked).toEqual([expect.stringMatching(/^Is caller computer .* next to you\?/)])
    expect(joined.node).toBeTruthy()
    await eventually(() => expect(rowFor(owner, caller)?.state).toBeTruthy())
  }, 60_000)

  it('a No at the terminal lets nobody in', async () => {
    const third = await fabric.computer('third')
    const term = terminal(['n'])
    const inviting = executeNetEngineCommand({ kind: 'invite', link: false }, cli(owner), term.io)
    await eventually(() => expect(term.emitted).toHaveLength(1))
    const joining = third.dispatch('netEngine.join', { ticket: term.emitted[0]!.value.uri }, true)
    await expect(joining).rejects.toBeTruthy()
    term.interrupt.abort()
    expect(await inviting).toBe(130)
    expect(rowFor(owner, third)).toBeUndefined()
  }, 60_000)

  it('status and devices read the profile; remove takes a device by its name', async () => {
    const status = terminal()
    expect(await executeNetEngineCommand({ kind: 'status' }, cli(owner), status.io)).toBe(0)
    expect(status.emitted[0]!.value.on).toBe(true)
    expect(status.emitted[0]!.text).toMatch(/^Networking: on/)

    const devices = terminal()
    await executeNetEngineCommand({ kind: 'devices' }, cli(owner), devices.io)
    const row = (devices.emitted[0]!.value as NetEngineStatus['devices']).find((device) => device.name === 'caller computer')
    expect(row).toBeTruthy()

    // addresses sets exactly the routes given, and none clears them.
    const set = terminal()
    await executeNetEngineCommand({ kind: 'addresses', device: row!.node, routes: ['tcp://192.168.7.9:47100'] }, cli(owner), set.io)
    expect(set.emitted[0]!.value.addresses).toEqual(['tcp://192.168.7.9:47100'])
    await executeNetEngineCommand({ kind: 'addresses', device: row!.node, routes: ['tcp://192.168.7.10:47100'] }, cli(owner), terminal().io)
    expect((await owner.dispatch('netEngine.status', {}, true)).devices.find((device: { node: string }) => device.node === row!.node).addresses).toEqual(['tcp://192.168.7.10:47100'])
    const cleared = terminal()
    await executeNetEngineCommand({ kind: 'addresses', device: row!.node, routes: [] }, cli(owner), cleared.io)
    expect(cleared.emitted[0]!.text).toMatch(/local network only/)

    await executeNetEngineCommand({ kind: 'remove', device: 'Caller Computer' }, cli(owner), terminal().io)
    await eventually(() => expect(rowFor(owner, caller)).toBeUndefined())
  }, 60_000)

  it('reset asks the service for a new identity, and says the other devices must pair again', async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    const client: NetEngineCliClient = {
      request: async (method, params) => {
        calls.push({ method, params })
        return { computer: 'cmp_0123456789abcdefghjkmnpqrs' } as never
      }
    }
    const term = terminal()
    expect(await executeNetEngineCommand(prepare('reset', '--yes'), client, term.io)).toBe(0)
    expect(calls.map((call) => call.method)).toEqual(['net.computer.reset'])
    expect(term.emitted[0]).toEqual({
      value: { computer: 'cmp_0123456789abcdefghjkmnpqrs' },
      text: 'This computer has a new identity (cmp_0123456789abcdefghjkmnpqrs). Pair your other devices with it again.'
    })
  })

  it('reset with more than one profile needs the profile named, and says which one it resets (R6)', async () => {
    const two = { request: async () => ({ profiles: [{ id: 'p1', slug: 'default', displayName: 'Default' }, { id: 'p2', slug: 'copy', displayName: 'Copy' }] }) as never }
    await expect(resetProfile(two, undefined, 'p1')).rejects.toThrow(/2 profiles: name the one to reset with --profile \(default, copy\)/)
    expect(await resetProfile(two, 'copy', 'copy')).toBe('Copy')
    const one = { request: async () => ({ profiles: [{ id: 'p1', slug: 'default', displayName: 'Default' }] }) as never }
    expect(await resetProfile(one, undefined, 'p1')).toBe('Default')
    const term = terminal()
    const client: NetEngineCliClient = { request: async () => ({ computer: 'cmp_0123456789abcdefghjkmnpqrs' }) as never }
    await executeNetEngineCommand({ kind: 'reset', profile: 'Copy' }, client, term.io)
    expect(term.emitted[0]!.text).toBe('This computer (profile Copy) has a new identity (cmp_0123456789abcdefghjkmnpqrs). Pair your other devices with it again.')
  })

  it('reset runs the real computer reset in the service: a new computer id', async () => {
    const before = (await owner.dispatch('net.status', {}, true)).computer
    const term = terminal()
    expect(await executeNetEngineCommand(prepare('reset', '--yes'), cli(owner), term.io)).toBe(0)
    const after = term.emitted[0]!.value.computer
    expect(after).toMatch(/^cmp_/)
    expect(after).not.toBe(before)
    expect((await owner.dispatch('net.status', {}, true)).computer).toBe(after)
  }, 60_000)

  it('a device that is not there is refused by name', async () => {
    const error = await executeNetEngineCommand({ kind: 'remove', device: 'nobody' }, cli(owner), terminal().io).catch((e) => e)
    expect(netEngineFailure(error)).toMatchObject({ code: 'bad_request', exitCode: 2, error: expect.stringMatching(/No device is called nobody/) })
  })
})

describe('net-engine routes through a profile with a 1.1 helper', () => {
  const fabric = new Fabric()
  let one: Computer
  beforeAll(async () => {
    fabric.network.minor = 1
    one = await fabric.computer('routes')
  }, 120_000)
  afterAll(() => fabric.close(), 120_000)
  const cli = (): NetEngineCliClient => ({ request: (method, params) => one.dispatch(method, params ?? {}, true) })

  // A public address (documentation ranges are refused as no class); nothing is dialled.
  it('saves a port forward, says when networking restarted for it, and tests each route', async () => {
    const term = terminal()
    const change = prepare('routes', '--public', '93.184.216.34:7443', '--test')
    expect(await executeNetEngineCommand(change, cli(), term.io)).toBe(0)
    const value = term.emitted[0]!.value
    expect(value.reach.public).toEqual(['tcp://93.184.216.34:7443'])
    expect(value.routes).toContain('tcp://93.184.216.34:7443')
    expect(value.restarted).toBe(true)
    expect(value.tests.map((test: { route: string }) => test.route)).toEqual(value.routes)
    // Read back without a change: nothing restarts.
    const read = terminal()
    await executeNetEngineCommand(prepare('routes'), cli(), read.io)
    expect(read.emitted[0]!.value).toMatchObject({ reach: { public: ['tcp://93.184.216.34:7443'] } })
    expect(read.emitted[0]!.value.restarted).toBeUndefined()
  }, 120_000)
})

describe('net-engine invite and join, through two profiles', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 120_000)

  it('makes no link with a code: invite --link is refused, and invite asks for a QR code with no kind', async () => {
    expect(() => prepare('invite', '--link')).toThrow(/no longer makes a link with a code/)
    const calls: Array<[string, unknown]> = []
    const client: NetEngineCliClient = {
      async request(method: string, params?: unknown) {
        calls.push([method, params])
        if (method === 'netEngine.status') return { devices: [], approvals: [], invites: [] } as never
        if (method === 'netEngine.invite') return { invitation: 'i1', uri: 'mousse://pair?n=Box#abc', expiresAt: 1 } as never
        return {} as never
      }
    }
    const term = terminal()
    // Gone from the open invitations with nobody allowed: it ended.
    expect(await executeNetEngineCommand(prepare('invite'), client, term.io)).toBe(1)
    expect(calls.find(([method]) => method === 'netEngine.invite')![1]).toEqual({})
    expect(term.emitted[0]!.value).toEqual({ invitation: 'i1', uri: 'mousse://pair?n=Box#abc', expiresAt: 1 })
    expect(term.said).toContain('The invitation ended.')
  })

  it('joins a link with a code made before, with the code typed at the joining terminal after a wrong one', async () => {
    const host = await fabric.computer('cli-host')
    const joiner = await fabric.computer('cli-joiner')
    const cli = (on: Computer): NetEngineCliClient => ({ request: (method, params, ms) => on.dispatch(method, params ?? {}, true) })
    // Made as an older version made it: the service still answers it, the CLI no longer asks for one.
    const made = (await host.dispatch('netEngine.invite', { kind: 'link' }, true)) as { invitation: string; uri: string; code: string }
    expect(made.code).toMatch(/^[0-9]{6}$/)
    expect(made.uri).not.toContain(made.code)
    // The code is never in the status: only the helper and the person who reads it out have it.
    expect(JSON.stringify(host.mms.netEngine.status())).not.toContain(made.code)
    const wrongCode = String((Number(made.code) + 1) % 1_000_000).padStart(6, '0')
    // After a wrong code the helper makes a new one: the person reads that one out.
    const shownNow = () => fabric.network.links.get(made.invitation)?.code
    const joining = terminal(['y', wrongCode, shownNow])
    expect(await executeNetEngineCommand(prepare('join', made.uri), cli(joiner), joining.io)).toBe(0)
    expect(joining.said.some((line) => /didn't work/.test(line))).toBe(true)
    expect(joining.emitted[0]!.text).toMatch(/^Paired with/)
    expect(JSON.stringify(host.mms.netEngine.status())).not.toMatch(/"code":"[0-9]{6}"/)
  }, 120_000)
})

describe('net-engine join of the code-free link invite makes, through two profiles', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = ['invite-way', 'route-readiness', 'join-probe', 'grant-roles', 'confirmed-link']
  afterAll(() => fabric.close(), 120_000)

  it('shows the name from the link and the grouped id, asks to compare it, then joins with that id', async () => {
    // Each on the same network, as a pasted link's computers are.
    let made = 0
    const on = (name: string) => {
      const identity = Buffer.from(`endpoint-${name}`).toString('hex')
      fabric.network.routes.set(identity, [`tcp://192.168.74.${++made}:47100`])
      fabric.network.ports.set(identity, 47100)
      return fabric.computer(name)
    }
    const host = await on('cl-cli-host')
    const joiner = await on('cl-cli-joiner')
    const cli = (on: Computer): NetEngineCliClient => ({ request: (method, params) => on.dispatch(method, params ?? {}, true) })
    const inviting = terminal(['y'])
    const invited = executeNetEngineCommand(prepare('invite'), cli(host), inviting.io)
    await eventually(() => expect(inviting.emitted).toHaveLength(1))
    const { uri } = inviting.emitted[0]!.value as { uri: string }
    const id = host.mms.netEngine.status().me!.device
    const grouped = id.match(/.{4}/g)!.join(' ')
    const joining = terminal(['y', 'y'])
    expect(await executeNetEngineCommand(prepare('join', uri), cli(joiner), joining.io)).toBe(0)
    expect(await invited).toBe(0)
    expect(joining.said[0]).toMatch(new RegExp(`\\(from the link\\) · ${grouped}$`))
    expect(joining.asked[0]).toMatch(/Is this the id on the other computer's screen\?/)
    expect(joining.emitted[0]!.text).toMatch(/^Paired with/)
    // Sent as a link with the id the person compared, never as a scan.
    const joins = (joiner.fake?.requests ?? []).filter((message) => message.op === 'join')
    expect(joins).toEqual([expect.objectContaining({ arrival: 'link', confirmed: id })])
  }, 120_000)
})

describe('net-engine join of a code-free link, against a stubbed service', () => {
  const KIND1 = ticket(1, ['tcp://192.168.1.5:7000'])
  function service(hostDevice?: string) {
    const calls: Array<[string, any]> = []
    const client: NetEngineCliClient = {
      async request(method: string, params?: unknown) {
        calls.push([method, params])
        if (method === 'netEngine.join.preview') return { kind: 1, name: 'Studio', destinations: [] } as never
        if (method === 'netEngine.join.check')
          return { kind: 1, name: 'Studio', device: '0404040404040404', ...(hostDevice ? { hostDevice } : {}), hints: [] } as never
        if (method === 'netEngine.status') return { devices: [], approvals: [], joins: [] } as never
        if (method === 'netEngine.join') return { node: 'n1', status: { devices: [] } } as never
        return {} as never
      }
    }
    return { calls, client }
  }

  it('--yes still asks to compare the id, and a No sends nothing', async () => {
    const { calls, client } = service('0404040404040404')
    const term = terminal(['n'])
    expect(await executeNetEngineCommand({ kind: 'join', ticket: KIND1, yes: true, both: false }, client, term.io)).toBe(1)
    expect(term.asked).toEqual([expect.stringMatching(/Is this the id on the other computer's screen/)])
    expect(term.said).toContain('Studio (from the link) · 0404 0404 0404 0404')
    expect(term.said).toContain('Nothing was sent.')
    expect(calls.map(([method]) => method)).not.toContain('netEngine.join')
    // A Yes with --yes joins with the id, asking nothing more.
    const yes = service('0404040404040404')
    expect(await executeNetEngineCommand({ kind: 'join', ticket: KIND1, yes: true, both: false }, yes.client, terminal(['y']).io)).toBe(0)
    expect(yes.calls.find(([method]) => method === 'netEngine.join')![1]).toEqual({
      ticket: KIND1,
      arrival: 'link',
      confirmed: '0404040404040404',
      back: false
    })
  })

  it('stops before anything is sent when networking here gives no id to compare', async () => {
    const { calls, client } = service()
    const term = terminal(['y', 'y'])
    expect(await executeNetEngineCommand({ kind: 'join', ticket: KIND1, yes: false, both: false }, client, term.io)).toBe(1)
    expect(term.said.join('\n')).toMatch(/can't pair from a pasted link/)
    expect(term.asked).toEqual([])
    expect(calls.map(([method]) => method)).not.toContain('netEngine.join')
  })
})

describe('net-engine join of a Send link', () => {
  /** A service that wants the code once the join is under way, and takes `good`. */
  function service(good: string) {
    const calls: Array<[string, any]> = []
    let pending = false
    let tries = 3
    let finish!: (value: unknown) => void
    let fail!: (error: Error) => void
    const client: NetEngineCliClient = {
      async request(method: string, params?: any) {
        calls.push([method, params])
        if (method === 'netEngine.status')
          return { devices: [], approvals: [], joins: pending ? [{ invitation: '09'.repeat(16), needsCode: true, attemptsLeft: tries, wrong: tries < 3 }] : [] } as never
        if (method === 'netEngine.join.preview')
          return {
            name: 'Studio',
            kind: 2,
            destinations: [
              { route: 'tcp://192.168.1.5:7000', label: '192.168.1.5:7000', cls: 'lan', automatic: true },
              { route: 'tcp://100.101.1.2:7000', label: '100.101.1.2:7000', cls: 'tailnet', automatic: false }
            ],
            shareable: []
          } as never
        if (method === 'netEngine.join') {
          pending = true
          return new Promise((resolve, reject) => ((finish = resolve), (fail = reject))) as never
        }
        if (method === 'netEngine.join.code') {
          if (params.code === good) {
            pending = false
            finish({ node: 'n1', status: { devices: [{ node: 'n1', name: 'Studio' }] } })
          } else tries -= 1
          return {} as never
        }
        throw new Error(method)
      }
    }
    return { client, calls, fail: (error: Error) => fail(error) }
  }

  it('lists the destinations, asks before dialling, and sends only the code typed at the terminal', async () => {
    const { client, calls } = service('123456')
    const term = terminal(['y', '111 111', '12345', '123 456'])
    expect(await executeNetEngineCommand({ kind: 'join', ticket: LINK, yes: false, both: false }, client, term.io)).toBe(0)
    // The destinations are the service's, by class, as the join dialog lists them.
    expect(term.said[0]).toMatch(/192\.168\.1\.5:7000 \(lan\).*100\.101\.1\.2:7000 \(tailnet\)/s)
    // One way unless asked for both, and the question says so.
    expect(term.said[0]).toMatch(/One way: it won't be able to use this computer\./)
    const join = calls.find(([method]) => method === 'netEngine.join')![1]
    expect(join).toEqual({ ticket: LINK, arrival: 'link', back: false })
    // The five-digit one never left the terminal.
    expect(calls.filter(([method]) => method === 'netEngine.join.code').map(([, p]) => p.code)).toEqual(['111111', '123456'])
    expect(term.said.some((line) => /didn't work/.test(line))).toBe(true)
    expect(term.emitted[0]!.text).toMatch(/Paired with Studio, one way/)
  })

  it('pairs both ways with --both, and says so before and after', async () => {
    const { client, calls } = service('123456')
    const term = terminal(['y', '123456'])
    expect(await executeNetEngineCommand({ kind: 'join', ticket: LINK, yes: false, both: true }, client, term.io)).toBe(0)
    expect(term.said[0]).toMatch(/It will also be able to use this computer\./)
    expect(calls.find(([method]) => method === 'netEngine.join')![1]).toEqual({ ticket: LINK, arrival: 'link', back: true })
    expect(term.emitted[0]!.text).toMatch(/Paired with Studio\. The other direction finishes on its own\./)
  })

  it('a join that fails while the code question waits ends the question and the command', async () => {
    const { client, fail } = service('123456')
    const term = terminal(['y'])
    // The code question waits as a terminal does, until a line is typed or the question is stopped.
    const asked = term.io.ask
    term.io.ask = (question, signal) => {
      if (!/code/.test(question)) return asked(question, signal)
      term.asked.push(question)
      setImmediate(() => fail(new Error('join_refused')))
      return new Promise((resolve) => signal?.addEventListener('abort', () => resolve(undefined), { once: true }))
    }
    await expect(executeNetEngineCommand({ kind: 'join', ticket: LINK, yes: false, both: false }, client, term.io)).rejects.toThrow(
      /join_refused/
    )
    expect(term.asked.some((question) => /code/.test(question))).toBe(true)
  }, 5000)

  it('a No sends nothing; without a terminal nothing is asked or sent, --yes included', async () => {
    const no = service('123456')
    expect(await executeNetEngineCommand({ kind: 'join', ticket: LINK, yes: false, both: false }, no.client, terminal(['n']).io)).toBe(1)
    // Only the preview was read: nothing was dialled.
    expect(no.calls.map(([method]) => method)).toEqual(['netEngine.join.preview'])
    for (const yes of [false, true]) {
      const piped = service('123456')
      await expect(executeNetEngineCommand({ kind: 'join', ticket: LINK, yes, both: false }, piped.client, terminal(['y', '123456'], false).io)).rejects.toThrow(
        /terminal/
      )
      expect(piped.calls).toEqual([])
    }
  })
})

describe('net-engine ssh (run by the other computer)', () => {
  /** What `runNetEngineSsh` writes for `input`, asking `serve` for the reply. */
  async function run(input: string, serve: (request: unknown) => Promise<Record<string, unknown> | undefined>) {
    const stdin = new PassThrough()
    let out = ''
    const done = runNetEngineSsh({ stdin, stdout: { write: (text: string) => (out += text) }, serve })
    stdin.write(input)
    await done
    stdin.destroy()
    return out.split('\n').filter(Boolean)
  }

  it('refuses a request past its limit, or one that never ends its line, without reaching the service', async () => {
    const serve = vi.fn(async () => ({}))
    expect(await run(`${'x'.repeat(70 * 1024)}\n`, serve)).toEqual(['mousse-ssh/1', '{"error":"bad_request"}'])
    expect(serve).not.toHaveBeenCalled()
    vi.useFakeTimers()
    try {
      const reading = run('{"op":', serve)
      await vi.advanceTimersByTimeAsync(ENGINE_LIMIT_DEFAULTS.sshRemoteReadMs + 1)
      expect(await reading).toEqual(['mousse-ssh/1', '{"error":"bad_request"}'])
    } finally {
      vi.useRealTimers()
    }
    expect(serve).not.toHaveBeenCalled()
  })

  it('its request limits can only be lowered', () => {
    const lower = readEngineLimits({ MOUSSE_NET_ENGINE_SSH_REMOTE_REQUEST_MAX_BYTES: '1024', MOUSSE_NET_ENGINE_SSH_REMOTE_READ_MS: '5000' })
    expect(lower.limits).toMatchObject({ sshRemoteRequestMaxBytes: 1024, sshRemoteReadMs: 5000 })
    const higher = readEngineLimits({ MOUSSE_NET_ENGINE_SSH_REMOTE_REQUEST_MAX_BYTES: String(1 << 30), MOUSSE_NET_ENGINE_SSH_REMOTE_READ_MS: '3600000' })
    expect(higher.limits).toMatchObject({
      sshRemoteRequestMaxBytes: ENGINE_LIMIT_DEFAULTS.sshRemoteRequestMaxBytes,
      sshRemoteReadMs: ENGINE_LIMIT_DEFAULTS.sshRemoteReadMs
    })
    expect(higher.problems).toHaveLength(2)
  })

  it('a service without a method says the command is not there yet', () => {
    // What the service answers for a method it does not have (`validateRequest`).
    expect(netEngineFailure({ code: 'method_not_allowed', message: 'Method not allowed: netEngine.join.code' })).toMatchObject({ code: 'not_supported' })
  })
})

describe('net-engine status with a Plus sign-in under way', () => {
  it('prints the sign-in page without its fragment, which holds the secret that approves it', async () => {
    const plus = {
      configured: true,
      linked: false,
      link: { userCode: 'C', verifyUrl: 'https://plus.test/link', expiresAt: 0, browserUrl: 'https://dash.mousse.work/link/r/abc#v=secret' }
    }
    const client = { request: async () => ({ enabled: true, on: true, helper: { state: 'running' }, identity: 'me', devices: [], approvals: [], plus }) }
    const term = terminal()
    expect(await executeNetEngineCommand({ kind: 'status' }, client as never, term.io)).toBe(0)
    expect(term.emitted[0]!.value.plus.link.browserUrl).toBe('https://dash.mousse.work/link/r/abc')
    expect(JSON.stringify(term.emitted)).not.toContain('secret')
  })
})

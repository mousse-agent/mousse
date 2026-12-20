/**
 * A bot's own sandbox network (docs/plans/bot-sandbox-setting.md, "Local servers"): the claim is that with the sandbox
 * on, a server one of the bot's held commands starts is reached by its next command and by nothing on this computer,
 * until the owner opens it, and that removing the forward closes it again.
 *
 * The argument rows are tables at the module that decides (`bubblewrapArgs`, `mousseHeldSpawn`, `heldStartFailure`).
 * The real rows run only on Linux with bubblewrap, nsenter and socat (a throwaway WSL 2 Ubuntu 24.04 for this PR): a
 * real holder, real commands joining it, and real connections from this computer.
 */
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BotLocalNetworks } from '../../../src/mms/bots/sandbox/localNetwork'
import { chosenBubblewrap } from '../../../src/mms/bots/sandbox/linuxHelpers'
import { bubblewrapArgs, heldStartFailure, mousseHeldSpawn, PUBLIC_WEB_ENV, PUBLIC_WEB_NOT_READY } from '../../../src/mms/bots/sandbox/mousseRunner'
import { onChildPath } from '../../../src/mms/bots/sandbox/probe'

const SYSTEM = { exists: (path: string) => ['/usr', '/etc'].includes(path), link: () => undefined }
const folders = { cwd: '/bots/files/alpha', writable: ['/bots/files/alpha'], readOnly: [] }
const ENTER = { enter: ['/usr/bin/nsenter', '-U', '-n', '--preserve-credentials', '-t', '4242', '--'] }

describe("a command joined to its bot's network", () => {
  it.each([
    ['blocked', false],
    ['public', true]
  ] as const)('network %s: makes no network of its own; the public web is told of the one relay there (no relay of its own)', (kind, proxied) => {
    const args = bubblewrapArgs('true', { ...folders, network: { kind }, shared: true }, SYSTEM)
    expect(args).not.toContain('--unshare-net')
    expect(args).not.toContain('/run/mousse-sandbox/relay')
    const env = args.flatMap((arg, index) => (arg === '--setenv' ? [`${args[index + 1]}=${args[index + 2]}`] : []))
    expect(env).toEqual(proxied ? PUBLIC_WEB_ENV.map(([name, value]) => `${name}=${value}`) : [])
    expect(args).toEqual(expect.arrayContaining(['--unshare-pid', '--die-with-parent']))
  })

  it('runs under nsenter, then bubblewrap; Direct never joins (it has this computer\'s network)', () => {
    const joined = mousseHeldSpawn({ kind: 'held', revision: 1, network: { kind: 'blocked' } }, 'true', { ...folders, local: ENTER }, 'linux', {}, { bwrap: '/opt/mousse/bwrap' })
    expect(joined.program).toBe('/usr/bin/nsenter')
    expect(joined.args.slice(0, 7)).toEqual([...ENTER.enter.slice(1), '/opt/mousse/bwrap'])
    expect(joined.args).not.toContain('--unshare-net')
    const direct = mousseHeldSpawn({ kind: 'held', revision: 1, network: { kind: 'direct' } }, 'true', { ...folders, local: ENTER }, 'linux', {}, { bwrap: '/opt/mousse/bwrap' })
    expect(direct.program).toBe('/opt/mousse/bwrap')
  })

  it("a join that fails (the network's holder gone) is the sandbox failing to start, not the command", () => {
    expect(heldStartFailure({ platform: 'linux', code: 1, output: "nsenter: cannot open /proc/4242/ns/user: No such file or directory\n", provider: 'Mousse' }))
      .toMatchObject({ reason: 'start_failed', detail: expect.stringContaining('nsenter: cannot open') })
    expect(heldStartFailure({ platform: 'linux', code: 1, output: 'grep found nothing\n', provider: 'Mousse' })).toBeUndefined()
  })
})

/**
 * The processes a network starts, hand-authored so the order of events can be chosen: the holder reports its child's pid
 * when the test writes it, nsenter's join check ends at once, and the relay says "ready" when the test writes it.
 */
class FakeChild extends EventEmitter {
  exitCode: number | null = null
  signalCode: string | null = null
  killed = false
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly info = new PassThrough()
  readonly stdio = [new PassThrough(), this.stdout, this.stderr, this.info]
  constructor(readonly program: string, readonly args: string[]) {
    super()
  }

  kill(signal = 'SIGTERM'): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false
    this.killed = true
    this.signalCode = signal
    setImmediate(() => { this.emit('exit', null, signal); this.emit('close', null, signal) })
    return true
  }

  end(code: number): void {
    this.exitCode = code
    this.emit('exit', code, null)
    this.emit('close', code, null)
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

function fakeNetworks(setpriv: string | null = null) {
  const started: FakeChild[] = []
  const spawnFake = (program: string, args: string[]) => {
    const child = new FakeChild(program, args)
    started.push(child)
    if (args.at(-1) === 'true') setImmediate(() => child.end(0))
    return child
  }
  const networks = new BotLocalNetworks({
    platform: 'linux', nsenter: '/usr/bin/nsenter', setpriv, bubblewrap: () => '/usr/bin/bwrap', socat: () => '/usr/bin/socat',
    publicWeb: () => ({ relay: '/opt/mousse/relay', socket: '/run/mousse/proxy.sock' }), spawn: spawnFake as unknown as typeof spawn
  })
  const find = async (what: string, nth = 0) => {
    for (let i = 0; i < 100; i++) {
      const found = started.filter((child) => child.args.includes(what))[nth]
      if (found) return found
      await tick()
    }
    throw new Error(`nothing started with ${what}`)
  }
  return { networks, started, holder: (nth = 0) => find('--info-fd', nth), relay: (nth = 0) => find('--listen', nth) }
}

describe('a tighter setting while the network or its relay starts', () => {
  it('stopped while its holder starts: the command gets no shared network, and the holder ends', async () => {
    const fake = fakeNetworks()
    const entry = fake.networks.ensure('b1', 'blocked')
    const holder = await fake.holder()
    fake.networks.stop('b1')
    holder.info.write('{"child-pid": 4242}')
    expect(await entry).toBeUndefined()
    expect(holder.killed).toBe(true)
    expect(fake.networks.running('b1')).toBe(false)
  })

  it('the public web narrowed while its relay starts: the relay ends, the command does not start, and it is no failure', async () => {
    const fake = fakeNetworks()
    const entry = fake.networks.ensure('b1', 'public')
    ;(await fake.holder()).info.write('{"child-pid": 4242}')
    const relay = await fake.relay()
    fake.networks.stopRelay('b1')
    relay.stdout.write('ready\n')
    await expect(entry).rejects.toMatchObject({ code: PUBLIC_WEB_NOT_READY })
    expect(relay.killed).toBe(true)
    expect(fake.networks.problem('b1')).toBeUndefined()
  })

  it('a relay that fails is recorded until one starts; the relay and socat end with Mousse where setpriv is there', async () => {
    const fake = fakeNetworks('/usr/bin/setpriv')
    const first = fake.networks.ensure('b1', 'public')
    ;(await fake.holder()).info.write('{"child-pid": 4242}')
    const failed = await fake.relay()
    expect([failed.program, ...failed.args.slice(0, 4)]).toEqual(['/usr/bin/setpriv', '--pdeathsig', 'KILL', '--', '/usr/bin/nsenter'])
    failed.stderr.write('cannot reach the proxy\n')
    await tick()
    failed.end(1)
    await expect(first).rejects.toMatchObject({ code: PUBLIC_WEB_NOT_READY })
    expect(fake.networks.problem('b1')).toMatch(/cannot reach the proxy/)
    const second = fake.networks.ensure('b1', 'public')
    ;(await fake.relay(1)).stdout.write('ready\n')
    expect(await second).toMatchObject({ enter: expect.arrayContaining(['-t', '4242']) })
    expect(fake.networks.problem('b1')).toBeUndefined()
    fake.networks.stopAll()
  })
})

// The real thing, where this computer has it.
const BWRAP = process.platform === 'linux' ? chosenBubblewrap(process.env, 'blocked') : undefined
const NSENTER = ['/usr/bin/nsenter', '/bin/nsenter'].find((path) => existsSync(path))
const SOCAT = process.platform === 'linux' ? onChildPath('socat', process.env) : undefined
const PYTHON = process.platform === 'linux' ? onChildPath('python3', process.env) : undefined
const CURL = process.platform === 'linux' ? onChildPath('curl', process.env) : undefined
const REAL = Boolean(BWRAP && NSENTER && SOCAT && PYTHON && CURL)

/** What answers on `127.0.0.1:port` of this computer: the page's text, or the error's code. */
function fetchHere(port: number): Promise<string> {
  return new Promise((resolve) => {
    const request = get({ host: '127.0.0.1', port, path: '/page.txt', timeout: 3_000 }, (response) => {
      let body = ''
      response.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')))
      response.on('end', () => resolve(body))
    })
    request.on('timeout', () => request.destroy(new Error('timeout')))
    request.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message))
  })
}

/** Whether something on this computer listens on `127.0.0.1:port`. */
function listensHere(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
  })
}

describe.runIf(REAL)("Linux: a bot's own sandbox network, for real", () => {
  let base = ''
  let networks: BotLocalNetworks | undefined
  const children: Array<ReturnType<typeof spawn>> = []
  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL')
    networks?.stopAll()
    networks = undefined
    if (base) rmSync(base, { recursive: true, force: true })
  })

  function setUp(): { files: string; networks: BotLocalNetworks } {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-servers-test-')))
    const files = join(base, 'files')
    mkdirSync(files)
    writeFileSync(join(files, 'page.txt'), 'hello from inside')
    networks = new BotLocalNetworks({ platform: 'linux', bubblewrap: () => BWRAP, socat: () => SOCAT, publicWeb: () => { throw new Error('no proxy in this test') } })
    return { files, networks }
  }

  /** A held command of the bot, as the runner starts it, joined to its network. */
  async function held(files: string, command: string, local = true) {
    const entry = local ? await networks!.ensure('bot-a', 'blocked') : undefined
    return mousseHeldSpawn({ kind: 'held', revision: 1, network: { kind: 'blocked' } }, command, { cwd: files, writable: [files], readOnly: [], ...(entry ? { local: entry } : {}) }, 'linux')
  }

  async function startServer(files: string, port: number): Promise<void> {
    const launch = await held(files, `exec python3 -m http.server ${port} --bind 127.0.0.1`)
    const child = spawn(launch.program, launch.args, { cwd: files, stdio: 'ignore' })
    children.push(child)
    // Ready once the bot's next command reaches it.
    for (let i = 0; i < 50; i++) {
      if (reachInside(files, port) === 'hello from inside') return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`the server did not start: ${reachInside(files, port)}`)
  }

  function reachInside(files: string, port: number): string {
    const launch = mousseHeldSpawn({ kind: 'held', revision: 1, network: { kind: 'blocked' } }, `curl -s --max-time 3 http://127.0.0.1:${port}/page.txt`, { cwd: files, writable: [files], readOnly: [], local: networks!.entryNow('bot-a')! }, 'linux')
    const result = spawnSync(launch.program, launch.args, { cwd: files, encoding: 'utf8', timeout: 10_000 })
    return result.stdout.includes('hello from inside') ? 'hello from inside' : `${result.status}: ${result.stderr.trim()}`
  }

  it("the bot's next command reaches its server; this computer doesn't, until the owner opens it; removing it closes it", async () => {
    const { files } = setUp()
    const port = 18_000 + Math.floor(Math.random() * 2_000)
    await startServer(files, port)
    // Its own next command, joined to the same network, reads the page.
    expect(reachInside(files, port)).toBe('hello from inside')
    // This computer's loopback is not the bot's: nothing listens there.
    expect(await listensHere(port)).toBe(false)
    // Opened to the owner's browser: a port Mousse picks on this computer's loopback serves the page.
    const forward = await networks!.open('bot-a', port, 'browser', 1)
    expect(forward).toMatchObject({ port, browser: true, revision: 1 })
    expect(await fetchHere(forward.hostPort)).toContain('hello from inside')
    expect(networks!.forwards('bot-a').map((item) => item.id)).toEqual([forward.id])
    // Removed: nothing listens there any more.
    expect(networks!.close('bot-a', forward.id)).toBe(true)
    expect(await listensHere(forward.hostPort)).toBe(false)
    expect(networks!.forwards('bot-a')).toEqual([])
  })

  it("another bot's commands are in another network: they don't reach this bot's server", async () => {
    const { files } = setUp()
    const port = 22_000 + Math.floor(Math.random() * 2_000)
    await startServer(files, port)
    const other = await networks!.ensure('bot-b', 'blocked')
    const launch = mousseHeldSpawn({ kind: 'held', revision: 1, network: { kind: 'blocked' } }, `curl -s --max-time 3 http://127.0.0.1:${port}/page.txt && echo reached`, { cwd: files, writable: [files], readOnly: [], local: other! }, 'linux')
    expect(spawnSync(launch.program, launch.args, { cwd: files, encoding: 'utf8', timeout: 10_000 }).stdout).not.toContain('reached')
  })

  it('stopping the network closes its forwards', async () => {
    const { files } = setUp()
    const port = 24_000 + Math.floor(Math.random() * 2_000)
    await startServer(files, port)
    const forward = await networks!.open('bot-a', port, 'browser', 1)
    networks!.stop('bot-a')
    expect(await listensHere(forward.hostPort)).toBe(false)
    expect(networks!.running('bot-a')).toBe(false)
  })
})

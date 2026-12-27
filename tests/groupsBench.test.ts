// The Groups bench (docs/groups-bench.md) reports "passed" from three readings: the server's files, the phone's screen
// and one comparison of what was sent with what was seen. A reading that overlooks something is silent, so these check
// that each kind of loss is seen. The other half is what a run may touch: only what it started itself, and nothing any
// more once it was cut short. That runs here against a made-up adb and emulator, never a real device. The apps, the
// server and a failing run are the bench's own job, not this file's.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { disagreeing } from '../scripts/groups-bench/builds.mjs'
import { Desktop } from '../scripts/groups-bench/desktop.mjs'
import { cancellable, Failed, listens, Missing, own, sleep, turn } from '../scripts/groups-bench/lib.mjs'
import { Phone, readChat, readScreen } from '../scripts/groups-bench/phone.mjs'
import { differences, readRecord } from '../scripts/groups-bench/record.mjs'
import { redact } from '../scripts/groups-bench/run.mjs'
import { Server } from '../scripts/groups-bench/server.mjs'
import { outcome, session } from '../scripts/groups-bench/session.mjs'

/** The bench runs on Linux alone. What starts real programs or reads the kernel's own tables is checked only there. */
const onLinux = process.platform === 'linux'
/** A real program, ended with its helpers when the test is over, however it ends. */
function start(program: string, args: string[], log: (text: string) => unknown = () => {}) {
  const child = own(program, args, { log })
  onTestFinished(() => child.stop(100))
  return child
}

const one = { text: 'one', sender: 'Mina', device: 'laptop' }
const two = { text: 'two', sender: 'Jo', device: 'phone' }
const three = { text: 'three', sender: 'Mina', device: 'tablet' }

describe('what was sent against what was seen', () => {
  it('is content with every message once, in order, under its sender', () => {
    expect(differences([one, two, three], [one, two, three])).toEqual([])
    expect(differences([], [])).toEqual([])
    // A screen does not say which device wrote.
    expect(differences([one, two], [{ text: 'one', sender: 'Mina' }, { text: 'two', sender: 'Jo' }])).toEqual([])
  })

  it.each([
    ['a lost message', [one, three], 'missing: "two"'],
    ['an empty chat', [], 'missing: "one"'],
    ['a message shown twice', [one, two, two, three], '2 times: "two"'],
    ['another order', [two, one, three], 'out of order'],
    ['another sender', [one, { ...two, sender: 'Mina' }, three], '"two" is under Mina, not Jo'],
    ['no sender', [one, { ...two, sender: undefined }, three], '"two" is under undefined, not Jo'],
    ['another device of the same person', [{ ...one, device: 'tablet' }, two, three], '"one" came from another device'],
    ['a message nobody sent', [one, two, three, { text: 'four', sender: 'Jo', device: 'phone' }], 'not sent in this run: "four"']
  ])('sees %s', (_, seen, problem) => {
    expect(differences([one, two, three], seen).join('\n')).toContain(problem)
  })
})

describe("the server's files", () => {
  // Two messages a server at mousse-spaces 3275ee5 stored for this bench: made-up people, throwaway keys. Mina wrote
  // `one` on one device and `two` on another.
  const GROUP = 'b62711f2704f6de98345c29fa1b8c0ff'
  const CHANNEL = '18a8fac3b3b84ea6d94f4aae05f25793'
  const MINA = '4d61a76673f4b1a389a64d1e7203448f'
  const JO = '04e643a6f596cdfdeea6a7ed50db83c6'
  const LAPTOP = '048b08e39a77c2c8fa61cdc7ef83fa6cb2291e2b90115ca1ee272a5a82c6f6ed6a9ceb95fdc8aeb9491c6dd80fa287f7acb066a9dde4d2d807974c0034fd01cc43'
  const TABLET = '0474efa9e18d20c89dc234223897620b793f91004507e10d6c219b392af31cc69e503eb451fa104739335fc3237540bcc189ccf43b373c703e4852c8f317c0d323'
  const start = 'a20158c1ab0178186d6f757373652d7370616365732d6d6573736167652d763102010350' + GROUP + '0450' + CHANNEL + '0550'
  const rows = [
    {
      seq: 1, id: 'f3d6f8e6d035359b7347ee61e635604b', device: LAPTOP, digest: '3b835a51a88aba746c8e2540d82f1c3386faee0cab1344b4c58a47d2e01e7a84',
      signed: start + 'f3d6f8e6d035359b7347ee61e635604b0650' + MINA + '075841' + LAPTOP + '081b000001a2b6108feb0964746578740a636f6e650b80'
        + '02584067e1b2a6e4c60d1d5f3bb553a53a4e66c0489aeb1c13ac327f6087e7eabaa8f15fdce1ccefbd83aa502b4569239c90cbb3667a8847cd4ad50ccb42c0ce3171bb'
    },
    {
      seq: 2, id: '57e3df18120a6cce0d09dd3d8313427f', device: TABLET, digest: '8bd7db6dc1c8e062b84887fea6d8975e43a40105727b5c282c3a68e5e8bd7aff',
      signed: start + '57e3df18120a6cce0d09dd3d8313427f0650' + MINA + '075841' + TABLET + '081b000001a2b61090420964746578740a6374776f0b80'
        + '02584014dbd6972d6565004739d900af049cbc682b123284d445eb2dbda2ffc1a94b94b8cc03032a3fc561f5017ee6abc1b61e7f5cb4fa9979860fb91cfda70f1e7c58'
    }
  ]
  let data: string
  let db: DatabaseSync
  const bytes = (hex: string) => Buffer.from(hex, 'hex')

  beforeEach(() => {
    data = mkdtempSync(join(tmpdir(), 'groups-bench-test-'))
    mkdirSync(join(data, 'spaces', GROUP), { recursive: true })
    db = new DatabaseSync(join(data, 'spaces', GROUP, 'space.sqlite'))
    // The columns the bench reads, as that server declares them, without the rules it adds for itself.
    db.exec(`CREATE TABLE members (id BLOB PRIMARY KEY, display TEXT) STRICT;
      CREATE TABLE devices (pub BLOB, member_id BLOB, revoked INTEGER NOT NULL DEFAULT 0) STRICT;
      CREATE TABLE messages (id BLOB, channel BLOB, seq INTEGER, member BLOB, author BLOB, signed BLOB, digest BLOB) STRICT;`)
    for (const [id, name] of [[MINA, 'Mina'], [JO, 'Jo']]) db.prepare('INSERT INTO members VALUES (?, ?)').run(bytes(id), name)
    for (const key of [LAPTOP, TABLET]) db.prepare('INSERT INTO devices (pub, member_id) VALUES (?, ?)').run(bytes(key), bytes(MINA))
    // Stored the other way round: the order is the server's number, not the row's place.
    for (const row of [...rows].reverse())
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)').run(bytes(row.id), bytes(CHANNEL), row.seq, bytes(MINA), bytes(row.device), bytes(row.signed), bytes(row.digest))
  })
  afterEach(() => {
    db.close()
    rmSync(data, { recursive: true, force: true })
  })

  it('give each message with its sender and device, in the order the server numbered them', () => {
    expect(readRecord(data, GROUP, CHANNEL)).toEqual([
      { seq: 1, text: 'one', sender: 'Mina', device: LAPTOP },
      { seq: 2, text: 'two', sender: 'Mina', device: TABLET }
    ])
  })

  it.each([
    ['words the author did not sign', () => db.prepare('UPDATE messages SET signed = ? WHERE seq = 1').run(bytes(rows[0].signed.replace('636f6e65', '636f6e66'))), /not signed by its author/],
    ['a sender the author did not sign', () => db.prepare('UPDATE messages SET member = ? WHERE seq = 1').run(bytes(JO)), /message 1 is stored under another member/],
    ['a device that is not its sender’s', () => db.prepare('UPDATE devices SET member_id = ? WHERE pub = ?').run(bytes(JO), bytes(TABLET)), /message 2 was signed by a device its sender does not have/],
    ['a cut-off message', () => db.prepare('UPDATE messages SET signed = ? WHERE seq = 2').run(bytes(rows[1].signed.slice(0, 100))), /ends too soon/]
  ])('are refused with %s', (_, damage, problem) => {
    damage()
    expect(() => readRecord(data, GROUP, CHANNEL)).toThrow(problem)
  })
})

describe("the phone's screen", () => {
  const node = (kind: string, name: string, attribute = 'text') => `<node index="0" class="android.${kind}" ${attribute}="${name}" enabled="true" bounds="[10,20][30,40]">`
  // The names and their order as Android 15 gave them for this app's Group chat; the words are made up.
  const chat = (...names: string[]) =>
    readChat(readScreen([node('widget.Button', 'Back'), node('widget.ListView', 'Messages'), ...names.map((name) => node('widget.TextView', name)), node('widget.Button', 'Emoji'), node('widget.EditText', ''), node('widget.Button', 'Send')].join('')))

  it('gives the sender and words of each message', () => {
    expect(chat('Select message', 'Mina', 'Tea &amp; toast', 'Select message', 'Mina', ':', 'At &quot;nine&quot;', 'Select message', 'You:', 'Yes')).toEqual([
      { sender: 'Mina', text: 'Tea & toast' },
      { sender: 'Mina', text: 'At "nine"' },
      { sender: 'You', text: 'Yes' }
    ])
  })

  it('tells an empty chat from no chat', () => {
    expect(chat()).toEqual([])
    expect(readChat(readScreen(node('widget.Button', 'Open Groups')))).toBeUndefined()
  })

  it('does not count a message that is not sent as delivered', () => {
    const rows = chat('Select message', 'Mina', 'one', 'You:', 'two', 'Not sent ·')
    expect(differences([{ text: 'one', sender: 'Mina' }, { text: 'two', sender: 'You' }], rows ?? [])).not.toEqual([])
  })
})

it('keeps keys, secrets and folders of this computer out of the logs', () => {
  const key = 'ab'.repeat(32)
  const log = redact(`opened /tmp/run-1/mina.key and ${homedir()}/.android/x\nkey ${key}\ntoken ${'Zm9v'.repeat(20)}==\nINFO | androidboot.qemu.adb.pubkey=QAAAAP8 name\nended: status 0`, '/tmp/run-1')
  expect(log).toBe('opened <run>/mina.key and <home>/.android/x\nkey <long value>\ntoken <long value>\nended: status 0')
})

/**
 * A computer with made-up emulators: `adb` as the bench calls it, and a program it can start. Every adb command is in
 * `asked` (only the question for an emulator's name is in `named`), every program it ended in `ended`.
 */
function computer({ others = 0, listedAfter = 0, booted = true, owned = true, id = (own: string) => own } = {}) {
  const emulators = new Map(Array.from({ length: others }, (_, at) => ['emulator-' + (5554 + at * 2), 'somebody else']))
  const asked: string[] = []
  const named: string[] = []
  const ended: string[] = []
  const children: { running: boolean; serial: string; own: boolean }[] = []
  let turns = Promise.resolve()
  const tools = {
    every: 1,
    portFree: async (port: number) => !emulators.has('emulator-' + port),
    listens: (pid: number) => children[pid].own,
    async turn() {
      const before = turns
      let done = () => {}
      turns = new Promise((resolve) => (done = resolve))
      await before
      return async () => done()
    },
    own(_: string, args: string[]) {
      const child = { running: true, own: owned, serial: 'emulator-' + args[args.indexOf('-port') + 1] }
      children.push(child)
      setTimeout(() => emulators.set(child.serial, id(args[args.indexOf('-id') + 1])), listedAfter)
      return {
        child: { pid: children.length - 1 },
        running: () => child.running,
        async stop() {
          ended.push(child.serial)
          child.running = false
          emulators.delete(child.serial)
        }
      }
    },
    async run(_: string, args: string[]) {
      if (args[0] === 'devices') return [...emulators.keys()].map((serial) => serial + '\tdevice\n').join('')
      const [, serial, ...command] = args
      if (command.join(' ') === 'emu avd id') {
        named.push(serial)
        return `${emulators.get(serial)}\r\nOK\r\n`
      }
      asked.push(command.join(' '))
      if (command[1]?.includes('boot_completed')) return booted ? '1\n' : '\n'
      return ''
    }
  }
  const phone = (run = 'a1') => new Phone({ sdk: '/sdk', avd: 'any', run, home: '/nowhere', log: () => {}, tools })
  return { phone, emulators, asked, named, ended, children }
}
/** Every kind of command a run gives its phone. */
const useOf = (phone: Phone) => [() => phone.picture('/nowhere/picture.png'), () => phone.crashes(), () => phone.closeApp(), () => phone.install({ app: 'a.apk', keys: 'k.apk' }), () => phone.disconnect()]

describe("the run's own emulator", () => {
  it('is used once it is known to be its own', async () => {
    const { phone, asked } = computer({ others: 1 })
    const mine = phone()
    await mine.start()
    await mine.closeApp()
    expect(asked.at(-1)).toBe('shell am force-stop com.ryspa.mousse.client')
  })

  it.each([
    ['answers with another name', { id: () => 'somebody else' }, ['emulator-5600']],
    ['is not what listens on its port', { owned: false }, []]
  ])('gets no command and is ended only as a child when it %s', async (_, wrong, asksName) => {
    const world = computer(wrong)
    const mine = world.phone()
    // It finds its port taken, and ends.
    if ('owned' in wrong) setTimeout(() => (world.children[0].running = false), 30)
    await expect(mine.start()).rejects.toThrow(Failed)
    for (const use of useOf(mine)) await expect(use()).rejects.toThrow()
    await mine.stop()
    expect([world.asked, world.named, world.ended]).toEqual([[], asksName, ['emulator-5600']])
  })

  it.each([
    ['its emulator has crashed and another took the name', (world: ReturnType<typeof computer>) => (world.children[0].running = false)],
    ['its port belongs to another process', (world: ReturnType<typeof computer>) => (world.children[0].own = false)],
    ['another emulator answers under the name', (world: ReturnType<typeof computer>) => world.emulators.set('emulator-5600', 'somebody else')]
  ])('gets no command any more once %s', async (_, lose) => {
    const world = computer()
    const mine = world.phone()
    await mine.start()
    const before = world.asked.length
    lose(world)
    for (const use of useOf(mine)) await expect(use()).rejects.toThrow()
    await mine.stop()
    expect(world.asked.slice(before)).toEqual([])
  })

  it('is not started as the fourth, also when two runs start together', async () => {
    const world = computer({ others: 2, listedAfter: 20 })
    const starts = await Promise.allSettled([world.phone('a1').start(), world.phone('b2').start()])
    expect(starts.map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
    expect((starts[1] as PromiseRejectedResult).reason).toBeInstanceOf(Missing)
    expect(world.children).toHaveLength(1)
  })

  it('makes room when something else started one meanwhile', async () => {
    const world = computer({ others: 2, listedAfter: 20 })
    const start = world.phone().start()
    setTimeout(() => world.emulators.set('emulator-5570', 'somebody else'), 5)
    await expect(start).rejects.toThrow(Missing)
    expect(world.asked).toEqual([])
  })
})

it.runIf(onLinux)('one bench at a time gets its turn', async () => {
  const take = async (ms: number) => {
    const done = await turn('groups-bench-test-' + process.pid, ms)
    onTestFinished(done)
    return done
  }
  const done = await take(1000)
  await expect(take(300)).rejects.toThrow(Missing)
  await done()
  await take(1000)
})

it.runIf(onLinux)('a port belongs to the process that listens on it', async () => {
  const server = createServer()
  onTestFinished(() => void server.close())
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const other = start('/usr/bin/sleep', ['30'])
  expect(listens(process.pid, [port])).toBe(true)
  expect(listens(process.pid, [port, 1])).toBe(false)
  expect(listens(other.child.pid!, [port])).toBe(false)
})

describe('a run that is cut short', () => {
  const soon = { longest: 10_000, cleanUp: {} }
  let folder: string
  beforeEach(() => (folder = mkdtempSync(join(tmpdir(), 'groups-bench-test-'))))
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  it('installs nothing on an emulator that was still starting', async () => {
    const world = computer({ booted: false })
    const mine = world.phone()
    const ending = new AbortController()
    let commands = 0
    const { error, trouble } = await session({
      ...soon,
      ending,
      work: async () => {
        setTimeout(() => ending.abort(new Failed('interrupted')), 30)
        await mine.start()
        await mine.install({ app: 'a.apk', keys: 'k.apk' })
      },
      cleanUp: { 'the emulator': () => ((commands = world.asked.length), mine.stop()) }
    })
    await sleep(30)
    expect([error?.message, trouble, world.ended]).toEqual(['interrupted', [], ['emulator-5600']])
    expect(world.asked.filter((command) => !command.includes('boot_completed'))).toEqual([])
    expect(world.asked).toHaveLength(commands)
  })

  // The program is a real one that leaves a file, so the first row shows that the second could have seen it start.
  it.runIf(onLinux).each([
    ['starts its server when nothing cuts it short', false],
    ['starts no server late', true]
  ])('%s', async (_, cut) => {
    const binary = join(folder, 'server')
    writeFileSync(binary, `#!/bin/sh\necho started > '${join(folder, 'started')}'\n`)
    chmodSync(binary, 0o700)
    const server = new Server({ binary, folder, log: () => {} })
    onTestFinished(() => server.stop())
    Object.assign(server, { port: 1, address: '127.0.0.1:1' })
    const ending = new AbortController()
    const { error } = await session({
      ...soon,
      ending,
      work: async () => {
        if (cut) ending.abort(new Failed('interrupted'))
        // A slow piece of work that knows nothing of the end.
        await new Promise((resolve) => setTimeout(resolve, 50))
        await server.start()
      },
      // Time to leave its file, had it started.
      cleanUp: { 'the server': () => sleep(200).then(() => server.stop()) }
    })
    expect(error?.message).toBe(cut ? 'interrupted' : 'the server ended while starting')
    expect(existsSync(join(folder, 'started'))).toBe(!cut)
  })

  it.each([
    ['takes nothing down before its work has stopped', 1000, ['work', 'taken down'], []],
    ['says when its work does not stop', 10, ['taken down'], ['a step went on after the run had ended']]
  ])('%s', async (_, settle, order, trouble) => {
    const seen: string[] = []
    const ending = new AbortController()
    const end = await session({
      longest: 10_000,
      ending,
      settle,
      work: async () => {
        ending.abort(new Failed('interrupted'))
        await new Promise((resolve) => setTimeout(resolve, 60))
        seen.push('work')
      },
      cleanUp: { all: async () => void seen.push('taken down') }
    })
    expect([seen, end.trouble]).toEqual([order, trouble])
  })

  it('ends by itself when it takes too long', async () => {
    const { error } = await session({ longest: 20, work: () => sleep(60_000), cleanUp: {} })
    expect(error?.message).toContain('the run took longer than')
  })

  it.runIf(onLinux)('still stops what it is stopping', async () => {
    const child = start('/usr/bin/sleep', ['30'])
    await cancellable(AbortSignal.abort(new Failed('interrupted')), () => child.stop())
    expect(child.running()).toBe(false)
  })
})

describe.runIf(onLinux)('a program the bench starts', () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  it.each([
    ['ends with the helpers it leaves behind', 'sleep 30 & echo $!; exec sleep 30'],
    ['is ended when it does not want to', "trap '' TERM; sleep 30 & echo $!; wait; wait"],
    ['leaves no helper when it has ended by itself', 'sleep 30 & echo $!']
  ])('%s', async (_, script) => {
    let said = ''
    const program = start('/bin/sh', ['-c', script], (text) => (said += text))
    const soon = { timeout: 5000, interval: 5 }
    await vi.waitFor(() => expect(said).toMatch(/^\d+\n/), soon)
    if (!script.includes('exec') && !script.includes('trap')) await vi.waitFor(() => expect(program.running()).toBe(false), soon)
    expect(alive(parseInt(said))).toBe(true)
    await program.stop(100)
    expect([program.running(), alive(parseInt(said))]).toEqual([false, false])
  })
})

describe('the result', () => {
  it('is no pass when something could not be taken down', async () => {
    const { error, trouble } = await session({
      longest: 10_000,
      work: async () => {},
      limit: 20,
      cleanUp: { one: async () => {}, two: () => Promise.reject(new Error('it did not end')), three: () => new Promise(() => {}) }
    })
    expect(trouble).toEqual(['two: it did not end', 'three: did not stop within 0.02 s'])
    expect(outcome({ error, trouble })).toMatchObject({ result: 'failed', cleanedUp: trouble })
  })

  it.each([
    ['passed', {}],
    ['failed', { error: new Failed('a message is missing') }],
    ['failed', { fault: 'something broken on purpose' }],
    ['not run', { error: new Missing('no emulator') }]
  ])('is "%s" for %o', (result, ended) => {
    expect(outcome({ trouble: [], ...ended })).toMatchObject({ result, cleanedUp: true })
  })

  it.each([
    ['is fine when the desktop service was not running', 'mousse failed (1): MMS is not running.', undefined],
    ['says when the desktop service did not stop', 'mousse failed (1): MMS stop timed out', 'MMS stop timed out']
  ])('%s', async (_, said, problem) => {
    const home = mkdtempSync(join(tmpdir(), 'groups-bench-test-'))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    let stopped = false
    const desktop = new Desktop({ home, log: () => {}, tools: { run: () => Promise.reject(new Error(said)) } })
    Object.assign(desktop, { app: { stop: async () => void (stopped = true) } })
    if (problem) await expect(desktop.stop()).rejects.toThrow(problem)
    else await desktop.stop()
    expect(stopped).toBe(true)
  })
})

it('builds of different protocol commits do not run together', () => {
  const pinned = { spaces: 'a'.repeat(64), net: 'b'.repeat(40) }
  const same = { sources: pinned }
  expect(disagreeing({ desktop: same, server: same, phone: same }, pinned)).toEqual([])
  const builds = { desktop: same, server: { sources: { ...pinned, spaces: 'c'.repeat(64) } }, phone: {} }
  expect(disagreeing(builds, pinned).join('\n')).toMatch(/^server has mousse-spaces cccccccccccc, not aaaaaaaaaaaa\nphone has mousse-spaces of an unknown commit/)
})

// The Groups bench (docs/groups-bench.md) reports "passed" from three readings: the server's files, the phone's screen
// and one comparison of what was sent with what was seen. A reading that overlooks something is silent, so these check
// that each kind of loss is seen. The other half is what a run may touch: only what it started itself, and nothing any
// more once it was cut short. That runs here against a made-up adb and emulator, never a real device. The apps, the
// server and a failing run are the bench's own job, not this file's.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createSecureServer } from 'node:https'
import { createServer, type AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { cargo, disagreeing, withBuilds } from '../scripts/groups-bench/builds.mjs'
import { decodeCbor, encodeCbor, signedBy, signRecord } from '../scripts/groups-bench/cbor.mjs'
import { Desktop } from '../scripts/groups-bench/desktop.mjs'
import { NativeDevice } from '../scripts/groups-bench/device.mjs'
import { busAddress } from '../scripts/groups-bench/keyring.mjs'
import { cancellable, connected, Failed, listens, Missing, own, sleep, turn } from '../scripts/groups-bench/lib.mjs'
import { Clients, loadSummary, watchOver } from '../scripts/groups-bench/load.mjs'
import { shareCores, used } from '../scripts/groups-bench/machine.mjs'
import { behind, figuresOf, SIZES, targetsOf, tooSlow, wrongCopies, wrongParts, wrongRows, wrongTimes } from '../scripts/groups-bench/measure.mjs'
import { inGroup, namesCut, Phone, readChat, readScreen, readWhole } from '../scripts/groups-bench/phone.mjs'
import { makeIssuer, Plus, signPass } from '../scripts/groups-bench/plus.mjs'
import { differences, openMessage, readRecord } from '../scripts/groups-bench/record.mjs'
import { Relay } from '../scripts/groups-bench/relay.mjs'
import { redact } from '../scripts/groups-bench/report.mjs'
import { checkPaths, pathsOf } from '../scripts/groups-bench/run.mjs'
import { interruptedSends, lostSends, twiceIn, wrongIn, wrongInRecord } from '../scripts/groups-bench/sends.mjs'
import { Server } from '../scripts/groups-bench/server.mjs'
import { outcome, session, summary } from '../scripts/groups-bench/session.mjs'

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

/** A Group's file in the folder `data`: the columns the bench reads, as the server declares them, without the rules it adds for itself. */
function groupFile(data: string, group: string) {
  mkdirSync(join(data, 'spaces', group), { recursive: true })
  const db = new DatabaseSync(join(data, 'spaces', group, 'space.sqlite'))
  db.exec(`CREATE TABLE members (id BLOB PRIMARY KEY, display TEXT) STRICT;
    CREATE TABLE devices (pub BLOB, member_id BLOB, revoked INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE TABLE messages (id BLOB, channel BLOB, seq INTEGER, member BLOB, author BLOB, signed BLOB, digest BLOB) STRICT;`)
  return db
}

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
    db = groupFile(data, GROUP)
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
      { seq: 1, id: rows[0].id, text: 'one', sender: 'Mina', device: LAPTOP, digest: rows[0].digest },
      { seq: 2, id: rows[1].id, text: 'two', sender: 'Mina', device: TABLET, digest: rows[1].digest }
    ])
  })

  it('are refused when a message is in a channel that nobody wrote in', () => {
    expect(readRecord(data, GROUP, CHANNEL, [CHANNEL])).toHaveLength(2)
    db.prepare('UPDATE messages SET channel = ? WHERE seq = 2').run(bytes('ab'.repeat(16)))
    expect(() => readRecord(data, GROUP, CHANNEL, [CHANNEL])).toThrow('in a channel that nobody wrote in')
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

  // As Android 15 gave them for a message without an answer.
  const whole = (...names: string[]) => readWhole(readScreen([node('widget.ListView', 'Messages'), ...names.map((name) => node('widget.TextView', name)), node('widget.Button', 'Emoji'), node('widget.EditText', ''), node('widget.Button', 'Send')].join('')))
  const unsure = ['You:', 'two', 'May not have been sent', ' · ', 'Retry', ' · ', 'Remove']
  const one = { sender: 'Mina', text: 'one' }
  const two = { sender: 'You', text: 'two' }
  it.each<[string, string[], object[]]>([
    ['a message without an answer', ['Select message', 'Mina', 'one', ...unsure], [one, { ...two, waiting: true, says: 'May not have been sent' }]],
    ['one in an empty chat', unsure, [{ ...two, waiting: true, says: 'May not have been sent' }]],
    ['one on its way', ['Select message', 'Mina', 'one', 'You:', 'two'], [one, { ...two, waiting: true, says: undefined }]],
    ['one that is there as delivered too', ['Select message', 'You:', 'two', ...unsure], [two, { ...two, waiting: true, says: 'May not have been sent' }]],
    ['only delivered ones', ['Select message', 'Mina', 'one', 'Select message', 'You:', 'two'], [one, two]]
  ])('tells %s apart', (_, names, rows) => {
    expect(whole(...names)).toEqual(rows)
  })

  it('finds a channel in the Group that is meant', () => {
    const at = (kind: string, name: string, y: number) => `<node class="android.widget.${kind}" text="${name}" enabled="true" bounds="[0,${y}][10,${y + 2}]">`
    const list = readScreen(['Group info for Tide bench', 'Collapse Tide bench', 'Open #general', 'Open #plans', 'Group info for Reef bench', 'Open #general', 'Open #drafts'].map((name, row) => at('Button', name, row * 10)).join(''))
    expect(inGroup(list, 'Tide bench', 'Open #general')?.y).toBe(21)
    expect(inGroup(list, 'Reef bench', 'Open #general')?.y).toBe(51)
    expect(inGroup(list, 'Reef bench', 'Open #plans')).toBeUndefined()
    expect(inGroup(list, 'Tide bench', 'Open #drafts')).toBeUndefined()
    expect(inGroup(list, 'Reef', 'Open #general')).toBeUndefined()
  })
})

describe('interrupted sends', () => {
  const HERE = 'aa'.repeat(16)
  const THERE = 'bb'.repeat(16)

  describe('what a place holds', () => {
    const [laptop, phone] = [{}, {}]
    const message = (text: string, seat: object, state: { recorded?: boolean; confirmed?: boolean } = {}) => ({ text, seat, sender: seat === laptop ? 'Mina' : 'Jo', recorded: true, confirmed: true, ...state })
    const row = (text: string, more = {}) => ({ text, sender: 'Mina', ...more })
    const waiting = { waiting: true }
    const elsewhere = { called: 'Reef bench #general', messages: [message('for Reef', laptop)] }
    /** `one` arrived. `two` did not reach the server, or it did and nobody told the laptop. */
    const wrong = (state: { recorded: boolean }, rows: object[], here = laptop) => {
      const place = { called: 'Tide bench #general', messages: [message('one', laptop), message('two', laptop, { ...state, confirmed: false })] }
      return wrongIn(place, [place, elsewhere], (sent: { seat: object }) => sent.seat === here, rows)
    }

    it.each<[string, { recorded: boolean }, object[], object?]>([
      ['a lost request as waiting', { recorded: false }, [row('one'), row('two', waiting)]],
      ['a lost request nowhere else', { recorded: false }, [row('one')], phone],
      ['a lost answer as waiting', { recorded: true }, [row('one'), row('two', waiting)]],
      ['a lost answer as delivered', { recorded: true }, [row('one'), row('two')]],
      ['a lost answer as delivered elsewhere', { recorded: true }, [row('one'), row('two')], phone]
    ])('takes %s', (_, state, rows, here) => {
      expect(wrong(state, rows, here)).toEqual([])
    })

    it.each<[string, { recorded: boolean }, object[], string, object?]>([
      ['shown as sent when it is not', { recorded: false }, [row('one'), row('two')], '"two" is shown as sent, and the server does not have it'],
      ['gone from the device that wrote it', { recorded: false }, [row('one')], 'missing: "two"'],
      ['waiting twice', { recorded: true }, [row('one'), row('two', waiting), row('two', waiting)], '2 times: "two"'],
      ['delivered twice', { recorded: true }, [row('one'), row('two'), row('two'), row('two', waiting)], '3 times: "two"'],
      ['missing elsewhere', { recorded: true }, [row('one')], 'missing: "two"', phone],
      ['waiting though it was confirmed', { recorded: false }, [row('one', waiting), row('two', waiting)], '"one" is not confirmed (on its way)'],
      ['from another Group', { recorded: true }, [row('one'), row('for Reef'), row('two', waiting)], '"for Reef" belongs in Reef bench #general'],
      ['out of sight', { recorded: true }, [row('one', { visible: false }), row('two', waiting)], '"one" is out of sight']
    ])('sees a message %s', (_, state, rows, problem, here) => {
      expect(wrong(state, rows, here).join('\n')).toContain(problem)
    })

    /** Four of the laptop's messages: `one` and `four` have arrived, `five` and `six` have got no answer. */
    const four = (recorded: boolean) => {
      const place = { called: 'Tide bench #general', messages: [message('one', laptop), message('four', laptop), message('five', laptop, { recorded, confirmed: false }), message('six', laptop, { recorded, confirmed: false })] }
      return { twice: (rows: object[]) => twiceIn(place, () => true, rows).map(({ text }: { text: string }) => text), wrong: (rows: object[]) => wrongIn(place, [place], () => true, rows) }
    }
    const [first, fourth, fifth, sixth] = [row('one'), row('four'), row('five', waiting), row('six', waiting)]

    it.each([
      ['both before what has arrived', [fifth, sixth, first, fourth]],
      ['one before what has arrived', [first, fifth, fourth, sixth]],
      ['the later one first', [first, fourth, sixth, fifth]]
    ])('sees messages that are not confirmed out of order: %s', (_, rows) => {
      for (const recorded of [false, true]) {
        expect(four(recorded).wrong([first, fourth, fifth, sixth])).toEqual([])
        expect(four(recorded).wrong(rows).join('\n')).toContain('out of order')
      }
    })

    it('tells a message that is there twice for want of an answer from everything else that is wrong', () => {
      const { twice, wrong } = four(true)
      const beside = [first, fourth, row('five'), fifth, sixth]
      expect(twice(beside)).toEqual(['five'])
      expect(wrong(beside)).toEqual([])
      expect(twice([first, fourth, fifth, sixth])).toEqual([])
      // Each of the two has to be in its place.
      expect(wrong([row('five'), first, fourth, fifth, sixth]).join('\n')).toContain('out of order')
      expect(wrong([first, fifth, fourth, row('five'), sixth]).join('\n')).toContain('out of order')
      // Without the server having it, that is something else.
      expect(four(false).twice(beside)).toEqual([])
      expect(four(false).wrong(beside).join('\n')).toContain('2 times: "five"')
    })

    it('leaves out a message that an app has lost, unless it comes twice', () => {
      const place = { called: 'Tide bench #general', messages: [message('one', laptop), message('two', laptop, { recorded: false, confirmed: false }), message('three', laptop)] }
      Object.assign(place.messages[1], { missing: true })
      const wrong = (rows: object[]) => [wrongIn(place, [place], () => true, rows), wrongInRecord(place, [place], rows, [])]
      expect(wrong([row('one'), row('three')])).toEqual([[], []])
      expect(wrong([row('one'), row('three'), row('two')])).toEqual([[], []])
      for (const problems of wrong([row('one'), row('two'), row('three'), row('two')])) expect(problems).toEqual(['2 times: "two"'])
    })

    describe("in the server's files", () => {
      const place = { called: 'Tide bench #general', messages: [message('one', laptop), message('two', laptop, { recorded: false, confirmed: false })] }
      const kept = { id: 'a', digest: 'signed a', seq: 7 }
      const sent = { text: 'one', ...kept, lost: null }
      const never = { text: 'two', id: 'b', digest: 'signed b', seq: null, lost: 'request' }
      const wrong = (rows: object[], sends: object[]) => wrongInRecord(place, [place, elsewhere], rows, sends).join('\n')

      it('takes one message for all its tries, whatever became of them', () => {
        expect(wrong([row('one', kept)], [{ ...sent, seq: null, lost: 'request' }, { ...sent, lost: 'answer' }, { ...sent, seq: null }, sent, never])).toBe('')
      })

      it.each<[string, object[], string]>([
        ['one that never reached it', [row('one', kept), row('two', { id: 'b', digest: 'signed b', seq: 8 })], 'not sent in this run: "two"'],
        ['one with another ID than it was sent with', [row('one', { ...kept, id: 'x' })], '"one" has another ID than when it was sent'],
        ['one with other words than were signed', [row('one', { ...kept, digest: 'signed x' })], '"one" has other signed words than when it was sent'],
        ['one with another number than the answer gave', [row('one', { ...kept, seq: 8 })], '"one" was answered with number 7, and has number 8'],
        ['one of another Group', [row('one', kept), row('for Reef', { id: 'c' })], '"for Reef" belongs in Reef bench #general']
      ])('sees %s', (_, rows, problem) => {
        expect(wrong(rows, [sent, never])).toContain(problem)
      })

      // The last try is the one that got through, and may come after a restart of the app.
      it.each<[string, object, string]>([
        ['with another number', { ...sent, seq: 107 }, '"one" was answered with number 107, and has number 7'],
        ['with another ID', { ...sent, id: 'x' }, '"one" was sent again under another ID'],
        ['with other signed words', { ...sent, digest: 'signed x' }, '"one" was sent again with other signed words'],
        ['with an answer about another message', { ...sent, answerFor: 'b' }, '"one" was answered with the ID of another message'],
        ['with a number for what is not there', { ...never, lost: 'answer', seq: 8 }, '"two" was answered with number 8, and is not there']
      ])('sees a last try %s', (_, last, problem) => {
        expect(wrong([row('one', kept)], [{ ...sent, lost: 'answer' }, never, last])).toContain(problem)
      })
    })
  })

  describe.runIf(onLinux)('the relay', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const author = publicKey.export({ type: 'spki', format: 'der' }).subarray(-65)
    const map = (fields: Record<number, unknown>) => new Map(Object.entries(fields).map(([key, value]) => [Number(key), value]))
    const frame = (kind: string, id: Buffer, body: Buffer) => encodeCbor(map({ 1: 1, 2: kind, 3: id, 5: body }))
    const signed = (text: string, group: string) => signRecord(map({ 1: 'mousse-spaces-message-v1', 3: Buffer.from(group, 'hex'), 4: randomBytes(16), 5: randomBytes(16), 6: randomBytes(16), 7: author, 10: text }), privateKey)

    /** A made-up server with real TLS that numbers what it takes, a relay before it, and a device that sends through that. */
    async function way() {
      const folder = mkdtempSync(join(tmpdir(), 'groups-bench-test-'))
      onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
      const binary = join(folder, 'keygen')
      writeFileSync(binary, '#!/bin/sh\necho 04\n', { mode: 0o700 })
      const server = new Server({ binary, folder, log: () => {} })
      await server.prepare()
      const read = (name: string) => readFileSync(server.file(name))
      const taken: Buffer[] = []
      const answers: { about?: Buffer } = {}
      const http = createSecureServer({ cert: read('leaf.pem'), key: read('leaf.key') }).listen(server.port, '127.0.0.1')
      const sockets = new WebSocketServer({ server: http }).on('connection', (socket) =>
        socket.on('message', (data: Buffer) => {
          const asked = decodeCbor(data)
          const message = decodeCbor(asked.get(5)).get(1)
          if (!taken.some((one) => one.equals(message))) taken.push(message)
          socket.send(frame('ok', asked.get(3), encodeCbor(map({ 1: answers.about ?? Buffer.from(openMessage(message).id, 'hex'), 2: 1 + taken.findIndex((one) => one.equals(message)) }))))
        }))
      const relay = new Relay({ device: 'laptop', server })
      await relay.start()
      const leave = () => {
        for (const socket of sockets.clients) socket.terminate()
        http.close()
      }
      onTestFinished(async () => {
        await relay.stop().catch(() => {})
        leave()
      })
      /** Gives the number the server answered with, or `cut` when the connection ended without an answer. */
      const send = (message: Buffer, kind = 'send') =>
        new Promise<number | 'cut'>((done) => {
          const socket = new WebSocket(`wss://127.0.0.1:${relay.port}/`, ['spaces'], { ca: read('ca.pem') })
          socket.on('error', () => {}).once('close', () => done('cut'))
          socket.once('open', () => socket.send(kind === 'send' ? frame(kind, randomBytes(16), encodeCbor(map({ 1: message }))) : message))
          socket.once('message', (data: Buffer) => {
            done(decodeCbor(decodeCbor(data).get(5)).get(2))
            socket.close()
          })
        })
      return { relay, send, leave, answers, texts: () => taken.map((message) => decodeCbor(decodeCbor(message).get(1)).get(10)) }
    }

    it('loses a message before the server, or the answer after it, and only in that Group', async () => {
      const { relay, send, texts } = await way()
      const [first, second, other] = [signed('first', HERE), signed('second', HERE), signed('other', THERE)]

      relay.lose('request', HERE)
      expect(await send(first)).toBe('cut')
      expect(texts()).toEqual([])
      expect(await send(other)).toBe(1)
      relay.mend()
      expect(await send(first)).toBe(2)

      relay.lose('answer', HERE)
      expect(await send(second)).toBe('cut')
      expect(texts()).toEqual(['other', 'first', 'second'])
      relay.mend()
      expect(await send(second)).toBe(3)
      expect(texts()).toHaveLength(3)

      const [{ id: one }] = relay.of('first')
      const [{ id: two }] = relay.of('second')
      expect(lostSends({ laptop: relay })).toEqual([
        { text: 'first', device: 'laptop', ids: [one], tries: [{ lost: 'request', seq: null }, { lost: null, seq: 2 }] },
        { text: 'second', device: 'laptop', ids: [two], tries: [{ lost: 'answer', seq: 3 }, { lost: null, seq: 3 }] }
      ])
    })

    it('notes an answer that is about another message', async () => {
      const { relay, send, answers } = await way()
      await send(signed('first', HERE))
      answers.about = randomBytes(16)
      await send(signed('second', HERE))
      expect(relay.sends.map(({ answerFor }: { answerFor?: string }) => answerFor)).toEqual([undefined, answers.about.toString('hex')])
    })

    it('has no connection for a device while the server is away', async () => {
      const { relay, send, leave } = await way()
      leave()
      expect(await send(signed('first', HERE))).toBe('cut')
      expect(relay.sends).toEqual([])
    })

    it('fails the run when something passes that it cannot read', async () => {
      const { relay, send } = await way()
      expect(await send(Buffer.from('not a frame'), 'anything')).toBe('cut')
      await expect(relay.stop()).rejects.toThrow('the relay of laptop met something it does not know')
    })
  })

  describe('from beginning to end, with made-up apps', () => {
    const [ONCE, KEPT] = [4267, 4268].map((number) => 'https://github.com/mousse-agent/mousse/issues/' + number)
    /** What an app does wrong. Without any of it, it keeps a message until it is confirmed, under its first ID, in one row. */
    type Habits = { twice?: boolean; forgets?: boolean; late?: boolean; anotherId?: boolean; byItself?: boolean }
    type Place = { group: string; channel: string }
    type Pending = Place & { text: string; id: string; since: number; says?: string; hidden?: boolean }

    /** Runs it against real server files and signed messages, on made-up time. `managed`: Jo's seat is no app. */
    async function scenario({ mina = {}, jo = {}, managed = false, fault }: { mina?: Habits; jo?: Habits; managed?: boolean; fault?: string } = {}) {
      const data = mkdtempSync(join(tmpdir(), 'groups-bench-test-'))
      const devices = ['desktop', managed ? 'native client' : 'phone', 'second device']
      const bytes = (hex: string) => Buffer.from(hex, 'hex')
      const members = { Mina: '11'.repeat(16), Jo: '22'.repeat(16) }
      const made = [['Tide bench', HERE], ['Reef bench', THERE]].map(([name, group], at) => {
        const db = groupFile(data, group)
        for (const [who, id] of Object.entries(members)) db.prepare('INSERT INTO members VALUES (?, ?)').run(bytes(id), who)
        const keys = Object.fromEntries(devices.map((device) => {
          const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
          const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-65)
          const member = device === devices[1] ? members.Jo : members.Mina
          db.prepare('INSERT INTO devices (pub, member_id) VALUES (?, ?)').run(pub, bytes(member))
          return [device, { privateKey, pub, member }]
        }))
        return { name, group, db, keys, channels: { general: `${at}a`.repeat(16), plans: `${at}b`.repeat(16) } as Record<string, string>, devices: Object.fromEntries(devices.map((device) => [device, keys[device].pub.toString('hex')])) }
      })
      const inside = (name: string) => made.find((one) => one.name === name)!
      let up = true
      const server = { data, stop: () => void (up = false), start: () => void (up = true) }

      const sign = (device: string, { group, channel, id, text }: Place & { id: string; text: string }) => {
        const { group: groupId, channels, keys } = inside(group)
        const fields = { 1: 'mousse-spaces-message-v1', 3: bytes(groupId), 4: bytes(channels[channel]), 5: bytes(id), 6: bytes(keys[device].member), 7: keys[device].pub, 10: text }
        return signRecord(new Map(Object.entries(fields).map(([key, value]) => [Number(key), value])), keys[device].privateKey)
      }
      /** The server takes a message once and gives its number. */
      const take = (signed: Buffer) => {
        const message = openMessage(signed)
        const { db } = made.find(({ group }) => group === message.group)!
        const known = db.prepare('SELECT seq FROM messages WHERE id = ?').get(bytes(message.id))
        if (known) return known.seq as number
        const { seq } = db.prepare('SELECT count(*) + 1 AS seq FROM messages').get() as { seq: number }
        db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)').run(...[message.id, message.channel].map(bytes), seq, ...[message.member, message.device].map(bytes), signed, bytes(message.digest))
        return seq
      }
      const delivered = ({ group, channel }: Place) => readRecord(data, inside(group).group, inside(group).channels[channel])

      class App {
        way: InstanceType<typeof Relay>
        open?: Place
        pending: Pending[] = []
        running = true
        constructor(readonly device: string, readonly habits: Habits) {
          this.way = new Relay({ device, server })
          setInterval(() => this.running && this.habits.byItself && this.work(), 1000)
        }
        /** Tries the first of each channel. After half a minute the person is asked instead. */
        work(asked = false) {
          const heads = this.pending.filter((one, at) => at === this.pending.findIndex(({ group, channel }) => group === one.group && channel === one.channel))
          for (const one of heads) {
            if (one.says && !asked) continue
            if (one.hidden && Date.now() - one.since < 25_000) continue
            if (this.send(one)) {
              this.pending = this.pending.filter((other) => other !== one)
              return this.work()
            }
            if (!this.habits.byItself || Date.now() - one.since > 30_000) one.says = 'May not have been sent'
          }
        }
        send(message: Pending) {
          if (!up) return false
          const signed = sign(this.device, message)
          const send = { ...openMessage(signed), lost: null as string | null, seq: null as number | null }
          this.way.sends.push(send)
          const losing = this.way.losing?.group === send.group ? this.way.losing.part : null
          if (losing !== 'request') send.seq = take(signed)
          send.lost = losing
          return !losing
        }
        write(text: string) {
          this.pending.push({ ...this.open!, text, id: randomBytes(16).toString('hex'), since: Date.now() })
          this.work()
        }
        rows() {
          const here = this.pending.filter(({ group, channel, hidden }) => !hidden && group === this.open!.group && channel === this.open!.channel)
          const arrived = delivered(this.open!)
          const waits = (one: Pending) => ({ text: one.text, sender: 'You', row: one.id, waiting: true, says: one.says })
          const beside = (one: Pending) => this.habits.twice && one.says
          return [
            ...arrived.map(({ id, text, sender }) => {
              const one = here.find((pending) => pending.id === id)
              return one && !beside(one) ? waits(one) : { id, text, sender, row: one ? 'copy of ' + id : id }
            }),
            ...here.filter((one) => beside(one) || !arrived.some(({ id }) => id === one.id)).map(waits)
          ]
        }
        close() {
          this.running = false
        }
        start() {
          this.running = true
          if (this.habits.forgets) this.pending = []
          for (const one of this.pending) Object.assign(one, { since: Date.now() }, this.habits.late && { hidden: true }, this.habits.anotherId && { id: randomBytes(16).toString('hex') })
        }
      }

      vi.useFakeTimers()
      onTestFinished(() => {
        vi.useRealTimers()
        for (const { db } of made) db.close()
        rmSync(data, { recursive: true, force: true })
      })
      const desk = new App('desktop', { byItself: true, ...mina })
      const other = new App(devices[1], jo)
      const goes = (app: App) => (channel: string, group: string) => void (app.open = { group, channel })
      const steps: string[] = []
      const unmet: { issue: string; device: string; message: string; seen: string }[] = []
      const ended = interruptedSends({
        server, fault, unmet, run: 'test', groups: made, ways: { desktop: desk.way, jo: other.way }, picture: async () => {},
        step: async (name: string, _: string, act: () => unknown) => {
          steps.push(name)
          return act()
        },
        desktop: {
          openChannel: (group: string, channel: string) => goes(desk)(channel, group), shows: () => true, transcript: () => desk.rows(), write: (_: string, text: string) => desk.write(text),
          retry: () => desk.work(true), stop: () => desk.close(), start: () => desk.start(), click: () => {}, reconnecting: () => !up
        },
        jo: {
          device: devices[1], ...(managed ? { seenBy: 'native client', called: "Jo's native client" } : { seenBy: 'phone screen', called: 'The phone', reopenChannel: goes(other) }),
          openChannel: goes(other), chat: () => other.rows(), write: (text: string) => other.write(text), tryToWrite: (text: string) => other.write(text),
          retry: () => other.work(true), closeApp: () => other.close(), openApp: () => other.start()
        },
        tablet: { write: (text: string, place: Place) => take(sign('second device', { ...place, text, id: randomBytes(16).toString('hex') })), messages: delivered }
      }).then((counts: object) => ({ counts, error: undefined }), (error: Error) => ({ counts: undefined, error }))
      let over = false
      void ended.then(() => (over = true))
      while (!over) await vi.advanceTimersByTimeAsync(100)
      const { counts, error } = await ended
      return { counts, problem: error?.message, unmet: unmet.map(({ issue, device, message }) => [device, issue, Number(/\d+/.exec(message)![0])]), said: unmet.map(({ seen }) => seen), steps, ...outcome({ error, trouble: [], fault, unmet }) }
    }

    it.each<[string, Parameters<typeof scenario>[0]]>([
      ['that wait for Retry on the phone', {}],
      ['that try again by themselves', { jo: { byItself: true } }],
      ['on the managed server', { managed: true }]
    ])('passes with apps that do as they should, %s', async (_, apps) => {
      expect(await scenario(apps)).toMatchObject({ result: 'passed', unmet: [], counts: { written: 25, arrived: 25 } })
    })

    it('goes on to the end and names each thing that each app does not meet', async () => {
      const today = { twice: true, forgets: true }
      const { result, unmet, counts, said } = await scenario({ mina: today, jo: today })
      expect(result).toBe('failed')
      expect(unmet).toEqual([['phone', ONCE, 15], ['desktop', ONCE, 14], ['desktop', KEPT, 20], ['phone', KEPT, 24]])
      expect(counts).toEqual({ written: 25, arrived: 23 })
      expect(said.join('\n')).toMatch(/Both as delivered and as "May not have been sent"[^]*Not on the server at the end either/)
    })

    it.each<[string, Parameters<typeof scenario>[0], string[][]]>([
      ['the desktop alone shows it twice', { mina: { twice: true } }, [['desktop', ONCE]]],
      ['the phone alone shows it twice', { jo: { twice: true } }, [['phone', ONCE]]],
      ['the desktop alone forgets it', { mina: { forgets: true } }, [['desktop', KEPT]]],
      ['the phone alone forgets it', { jo: { forgets: true } }, [['phone', KEPT]]],
      ['the desktop has a stand-in beside it', { managed: true, mina: { twice: true, forgets: true } }, [['desktop', ONCE], ['desktop', KEPT]]]
    ])('names one app when %s', async (_, apps, expected) => {
      const { result, unmet } = await scenario(apps)
      expect(result).toBe('failed')
      // One that shows it twice and keeps it does so again after its restart.
      expect([...new Set(unmet.map(([device, issue]) => `${device} ${issue}`))]).toEqual(expected.map((one) => one.join(' ')))
    })

    it('does not take a message for kept that comes long after the restart', async () => {
      const { result, unmet, counts, said } = await scenario({ mina: { late: true } })
      expect([result, unmet, counts]).toEqual(['failed', [['desktop', KEPT, 20]], { written: 25, arrived: 25 }])
      expect(said[0]).toContain('It came later')
    })

    it.each<[string, Parameters<typeof scenario>[0], string]>([
      ['an app sends it again under another ID', { mina: { anotherId: true } }, 'under another ID'],
      ['the phone app does so', { jo: { anotherId: true } }, 'under another ID'],
      ['the stand-in shows it twice', { managed: true, jo: { twice: true } }, 'which is no app'],
      ['the stand-in forgets it', { managed: true, jo: { forgets: true } }, "is gone from Jo's native client"],
      ['the way is never mended', { fault: 'never-mended' }, 'Tide bench #general on the desktop: "Message'],
      ['it is sent again as a new message', { fault: 'sent-twice' }, '2 times: "Message'],
      ['it is written in the other Group too', { fault: 'other-group' }, 'belongs in Tide bench #general']
    ])('ends at once when %s', async (_, { mina, jo, ...apps }, reason) => {
      const today = apps.managed ? {} : { twice: true }
      const { result, problem, counts, steps } = await scenario({ ...apps, mina: { ...today, ...mina }, jo: { ...today, ...jo } })
      expect(problem).toContain(reason)
      expect([result, counts]).toEqual(['failed', undefined])
      expect(steps).not.toContain("The server's files hold what they should, at the end")
    })
  })
})

it('keeps keys, secrets and folders of this computer out of the logs', () => {
  const key = 'ab'.repeat(32)
  const log = redact(`opened /tmp/run-1/mina.key and ${homedir()}/.android/x\nkey ${key}\ntoken ${'Zm9v'.repeat(20)}==\nINFO | androidboot.qemu.adb.pubkey=QAAAAP8 name\nended: status 0`, '/tmp/run-1')
  expect(log).toBe('opened <run>/mina.key and <home>/.android/x\nkey <long value>\ntoken <long value>\nended: status 0')
})

type Device = { serial: string; id: string }
/** An adb server: what it is connected to, by number. A new one counts from 1 again. */
type Adb = { devices: Map<string, Device>; next: number }

/**
 * A computer with made-up emulators: `adb` as the bench calls it, and programs it can start. `shared` is the adb server
 * everybody uses. A run may have its own at a socket (`-L`), which like the real one knows only what it is told of while
 * it is kept from looking around, and which adb starts anew when it has ended. Every command that reached a device is in
 * `asked` (only the question for an emulator's name is in `named`), one that reached somebody else's in `strayed`,
 * every program the bench ended in `ended`. `before` runs when a command is on its way.
 */
function computer({ others = 0, listedAfter = 0, booted = true, owned = true, id = (own: string) => own } = {}) {
  /** What is there, by name: the emulator that has the port now. */
  const devices = new Map<string, Device>()
  const connect = (adb: Adb, device: Device) => void adb.devices.set(String(adb.next++), device)
  /** A server that looks around finds everything, somebody else's first. */
  const adbServer = (looksAround: boolean): Adb => {
    const adb: Adb = { devices: new Map(), next: 1 }
    if (looksAround) for (const device of [...devices.values()].sort((a, b) => +mine(a) - +mine(b))) connect(adb, device)
    return adb
  }
  const mine = (device: Device) => device.id.startsWith('groups-bench-')
  const world = { shared: adbServer(true), privates: new Map<string, Adb>(), before: (_command: string) => {},
    /** What `uiautomator` says is on the screen. */
    screen: () => '<node class="android.widget.Button" text="Send" enabled="true" bounds="[0,0][9,9]">' }
  /** An emulator comes, in the place of one that had its name, and tells the shared server. */
  const appear = (serial: string, id: string) => {
    leave(serial)
    const device = { serial, id }
    devices.set(serial, device)
    connect(world.shared, device)
  }
  const leave = (serial: string) => {
    const device = devices.get(serial)
    devices.delete(serial)
    for (const adb of [world.shared, ...world.privates.values()]) for (const [number, one] of adb.devices) if (one === device) adb.devices.delete(number)
  }
  for (let at = 0; at < others; at++) appear('emulator-' + (5554 + at * 2), 'somebody else')
  const asked: string[] = []
  const named: string[] = []
  const strayed: string[] = []
  const ended: string[] = []
  const children: { running: boolean; serial: string; own: boolean }[] = []
  let turns = Promise.resolve()
  const quiet = (env: Record<string, string>) => env.ADB_USB === '0' && env.ADB_EMU === '0' && env.ADB_MDNS === '0'
  const tools = {
    every: 1,
    portFree: async (port: number) => !devices.has('emulator-' + port),
    listens: (pid: number) => children[pid].own,
    async turn() {
      const before = turns
      let done = () => {}
      turns = new Promise((resolve) => (done = resolve))
      await before
      return async () => done()
    },
    async announce(socket: string, port: number) {
      const adb = world.privates.get(socket)
      const device = devices.get('emulator-' + (port - 1))
      if (adb && device && ![...adb.devices.values()].includes(device)) connect(adb, device)
    },
    own(_: string, args: string[], { env }: { env: Record<string, string> }) {
      const socket = args[0] === '-L' ? args[1].replace('localfilesystem:', '') : undefined
      const serial = socket ?? 'emulator-' + args[args.indexOf('-port') + 1]
      const child = { running: true, own: owned, serial }
      children.push(child)
      const adb = adbServer(!quiet(env))
      if (socket) world.privates.set(socket, adb)
      else setTimeout(() => appear(serial, id(args[args.indexOf('-id') + 1])), listedAfter)
      return {
        child: { pid: children.length - 1 },
        running: () => child.running,
        async stop() {
          ended.push(socket ? 'its adb' : serial)
          child.running = false
          if (!socket) leave(serial)
          // Not one that adb has started there since.
          else if (world.privates.get(socket) === adb) world.privates.delete(socket)
        }
      }
    },
    async run(_: string, args: string[], { env }: { env: Record<string, string> }) {
      let rest = args
      const socket = args[0] === '-L' ? args[1].replace('localfilesystem:', '') : undefined
      if (socket) rest = args.slice(2)
      const [by, which, ...words] = rest
      const command = words.join(' ')
      if (by === 'kill-server') {
        world.privates.delete(socket!)
        return ''
      }
      if (command === 'emu avd id') {
        // adb asks the emulator's own port, not a server.
        named.push(which)
        return `${devices.get(which)?.id}\r\nOK\r\n`
      }
      if (by !== 'devices') world.before(command)
      if (socket && !world.privates.has(socket)) world.privates.set(socket, adbServer(!quiet(env)))
      const adb = socket ? world.privates.get(socket)! : world.shared
      if (by === 'devices') return 'List of devices attached\n' + [...adb.devices].map(([number, { serial }]) => `${serial}          device product:sdk model:any transport_id:${number}\n`).join('')
      const reached = by === '-t' ? adb.devices.get(which) : [...adb.devices.values()].find(({ serial }) => serial === which)
      if (!reached) throw new Error(`adb failed (1): no device '${which}'`)
      asked.push(command)
      if (!mine(reached)) strayed.push(command)
      if (command.includes('boot_completed')) return booted ? '1\n' : '\n'
      if (command.startsWith('shell pm list packages')) return 'package:' + command.split(' ').at(-1)
      if (command.includes('MakeKey')) return 'publicKey=04' + 'ab'.repeat(64)
      if (command.startsWith('exec-out uiautomator')) return world.screen()
      return ''
    }
  }
  const phone = (run = 'a1') => new Phone({ sdk: '/sdk', avd: 'any', run, home: '/nowhere/' + run, log: () => {}, tools })
  return {
    phone, world, appear, asked, named, strayed, ended, children,
    /** Everybody's adb server starts anew, and somebody else's device gets the number this run's emulator had. */
    restartShared: () => (devices.set('a phone', { serial: 'a phone', id: 'somebody else' }), (world.shared = adbServer(true))),
    /** The run's own adb server ends, and nobody has told the bench yet. */
    endPrivate: () => world.privates.clear()
  }
}
/** Every kind of command a run gives its phone. */
const useOf = (phone: Phone) => [() => phone.picture('/nowhere/picture.png'), () => phone.crashes(), () => phone.closeApp(), () => phone.install('a.apk'), () => phone.disconnect(), () => phone.reach(4000), () => phone.makeKey('k.apk'), () => phone.cutNames()]

describe('a Group the phone app does not open', () => {
  const SPACE = 'e012c8e33634a47190a3b5597087e6da'
  const [UNNAMED, OWN, OTHER] = ['Group info for Unnamed Group', ...['e012c8', '00c2e6'].map((id) => `Group info for Group ${id}, not reachable right now: Not reachable`)]
  const refused = (name: string, code = 'invalid_request') => `${name} can’t be opened. Something went wrong (${code}). Try again. If this stays, update the app.`
  const list = (...rows: string[]) => ['Groups', 'Search Groups', ...rows, 'Groups', 'Add a Group']
  const sheet = (row: string, words: string) => [...list(row), 'Group info', 'Close', words]

  /**
   * The real `refusedGroup` on this run's own made-up emulator, by a made-up clock. `app` is what the screen shows after
   * so many looks and touches; a name that starts with "off:" cannot be touched. Gives the code and everything touched.
   */
  async function look(app: (looks: number, touched: string[]) => string[]) {
    const at = computer()
    const mine = at.phone()
    await mine.start()
    const touched: string[] = []
    let looks = 0
    let shown: string[] = []
    at.world.screen = () => {
      shown = app(++looks, touched)
      return shown.map((name, y) => `<node class="android.widget.Button" text="${name.replace('off:', '')}" enabled="${!name.startsWith('off:')}" bounds="[0,${y * 10}][8,${y * 10 + 8}]">`).join('')
    }
    at.world.before = (command) => {
      const y = /^shell input tap \d+ (\d+)$/.exec(command)?.[1]
      if (y) touched.push(shown[(Number(y) - 4) / 10])
    }
    vi.useFakeTimers()
    onTestFinished(() => void vi.useRealTimers())
    const code = mine.refusedGroup(SPACE).catch((error: Error) => error)
    await vi.advanceTimersByTimeAsync(100_000)
    expect(at.strayed).toEqual([])
    return { code: await code, touched }
  }

  it.each<[string, string[], string]>([
    ['by the name it has once it was tried', [OWN], 'Group e012c8'],
    ['as long as it has no name', [UNNAMED], 'Unnamed Group'],
    // The list is read again just after the first look.
    ['when it gets that name between two looks', [UNNAMED, OWN], 'Group e012c8']
  ])('is touched %s', async (_, rows, name) => {
    const { code, touched } = await look((looks, touched) => (touched.length && looks > 2 ? sheet(rows.at(-1)!, refused(name)) : list(rows[Math.min(looks, rows.length) - 1])))
    expect(code).toBe('invalid_request')
    expect(touched).toHaveLength(1)
    expect(rows).toContain(touched[0])
  })

  it('is found behind what is new in the app and on another tab', async () => {
    const { code, touched } = await look((_, touched) => {
      if (!touched.includes('Close')) return ['Threads', 'Groups', "What's new in Mousse", 'Close']
      if (!touched.includes('Groups')) return ['Threads', 'Groups']
      return touched.includes(OWN) ? sheet(OWN, refused('Group e012c8')) : list(OWN)
    })
    expect([code, touched]).toEqual(['invalid_request', ['Close', 'Groups', OWN]])
  })

  it('is not touched again while it is open and says nothing yet, also when its name changes behind it', async () => {
    const { code, touched } = await look((looks, touched) => {
      if (!touched.length) return list(UNNAMED)
      return looks < 60 ? sheet(looks < 30 ? UNNAMED : OWN, 'Loading') : sheet(OWN, refused('Group e012c8'))
    })
    expect([code, touched]).toEqual(['invalid_request', [UNNAMED]])
  })

  it('is touched again when nothing came of it', async () => {
    const { code, touched } = await look((_, touched) => (touched.length < 2 ? list(OWN) : sheet(OWN, refused('Group e012c8'))))
    expect([code, touched]).toEqual(['invalid_request', [OWN, OWN]])
  })

  it.each<[string, string[]]>([
    ['another Group', [OTHER]],
    ['one of two without a name', [UNNAMED, UNNAMED]],
    ['a row that cannot be touched', ['off:' + OWN]],
    ['an open Group', ['Group info for Tide bench']]
  ])('is not %s', async (_, rows) => {
    const { code, touched } = await look(() => list(...rows))
    expect(code).toBeInstanceOf(Failed)
    expect(touched).toEqual([])
  })

  it.each([
    ['another Group', refused('Group 00c2e6')],
    ['no code', 'Group e012c8 can’t be opened right now. The server does not answer right now.'],
    ['no Group', 'Something went wrong (invalid_request).']
  ])('has not answered with words that name %s', async (_, words) => {
    const { code, touched } = await look((_, touched) => (touched.length ? sheet(OWN, words) : list(OWN)))
    expect(code).toBeInstanceOf(Failed)
    expect(touched).toEqual([OWN])
  })
})

it('the phone looks no name up once every network has the DNS server that is not there', () => {
  // Shortened from `dumpsys connectivity --short` on Android 15.
  const network = (id: number, dns: string) => `  NetworkAgentInfo{network{${id}}  lp{{InterfaceName: eth0 DnsAddresses: [ /10.0.2.3 ] ${dns}Domains: null MTU: 1500 ]}}}`
  const cut = 'UsePrivateDns: true PrivateDnsServerName: nowhere.invalid '
  expect(namesCut([network(100, cut), network(101, cut)].join('\n'))).toBe(true)
  for (const said of ['', network(100, ''), [network(100, cut), network(101, '')].join('\n'), network(100, 'UsePrivateDns: true PrivateDnsServerName: dns.example ')]) expect(namesCut(said)).toBe(false)
})

it('a D-Bus address says any folder, and is plain text in the configuration of the bus', () => {
  expect(busAddress('/tmp/groups-1/k_a.b/bus')).toBe('unix:path=/tmp/groups-1/k_a.b/bus')
  expect(busAddress('/tmp/a b&<c>,;=%"é/bus')).toBe('unix:path=/tmp/a%20b%26%3cc%3e%2c%3b%3d%25%22%c3%a9/bus')
})

describe('under load', () => {
  // Three Groups of two listeners: 240 messages in the busy one, after 100 and 200 of which a listener comes back, 24 in
  // the quiet one and one in the last.
  const plan = { groups: 3, people: 2, history: 2, alone: 6, together: 12, rate: 20 }
  const counts = [240, 24, 1]
  const say = (group: number, i: number) => `Group ${group} message ${i}, run abc. The draft is ready for review. Please send comments by Friday.`
  const quick = 5000
  /**
   * What the clients write down when all is well: every message begins when it is due and is with everyone 5 ms later.
   * Only a member that is away for 120 ms has the two of that time later, 1 ms after it is back.
   */
  function run() {
    const start = (group: number, i: number) => (group === 0 ? 6_000_000 + i * 50_000 : group === 1 ? i * 1_000_000 + ([7, 8, 11, 12, 15, 16].includes(i) ? 25_000 : 0) : 30_000_000)
    const messages = counts.flatMap((count, group) =>
      Array.from({ length: count }, (_, i) => ({ group, i, id: `${group}-${i}`, due: start(group, i), sent: start(group, i), acknowledged: start(group, i) + 1000, arrived: [quick - 1000, quick] }))
    )
    const rejoins = [[1, 100], [2, 200]].map(([member, after]) => {
      const left = messages[after - 1].due + messages[after - 1].arrived[member - 1]
      const back = left + 120_000
      for (const missed of [messages[after], messages[after + 1]]) missed.arrived[member - 1] = back + 1000 - missed.due
      return { member, after, left, back }
    })
    return { plan, messages, rejoins, listeners: counts.flatMap((got, group) => [1, 2].map((member) => ({ group, member, got, rejoined: group === 0 ? 1 : 0 }))) }
  }
  type Run = ReturnType<typeof run>
  const of = (at: Run, group: number) => at.messages.filter((one) => one.group === group)

  it('is content when every listener has every message', () => expect(wrongCopies(run())).toEqual([]))

  it.each<[string, (at: Run) => unknown, string]>([
    ['a copy that did not arrive', (at) => at.listeners[2].got--, 'member 1 of Group 1 has 23 of 24 messages'],
    ['one copy too many', (at) => at.listeners[4].got++, 'member 1 of Group 2 has 2 of 1 messages'],
    ['a listener nobody heard of again', (at) => at.listeners.pop(), '5 listeners reported, of 6'],
    ['a listener that is there twice', (at) => (at.listeners[1] = at.listeners[0]), 'member 2 of Group 0 has 0 of 240 messages'],
    ['a message that was never sent', (at) => at.messages.splice(239, 1), '239 messages of Group 0 are written down, of 240'],
    ['a member without a time', (at) => at.messages[0].arrived.pop(), 'has no time for every member'],
    ['two messages with one ID', (at) => (at.messages[1].id = at.messages[0].id), 'two messages have one ID'],
    ['a listener that never lost its connection', (at) => at.rejoins.pop(), '1 reconnects are written down'],
    ['another listener that came back', (at) => (at.rejoins[1].member = 1), 'or others than the 2 that should be'],
    ['a listener that says it came back once more', (at) => at.listeners[0].rejoined++, 'member 1 of Group 0 says it reconnected 2 times, and 1 are written down'],
    ['a listener of the quiet Group that came back', (at) => at.listeners[3].rejoined++, 'member 2 of Group 1 says it reconnected 1 times, and 0'],
    ['a listener that does not say it', (at) => Reflect.deleteProperty(at.listeners[5], 'rejoined'), 'member 2 of Group 2 says it reconnected undefined times']
  ])('sees %s', (_, spoil, problem) => {
    const at = run()
    spoil(at)
    expect(wrongCopies(at).join('\n')).toContain(problem)
  })

  /** Moves a message in time, with everything that happened to it. */
  const move = (row: Run['messages'][number], us: number) => ['due', 'sent', 'acknowledged'].forEach((name) => (row[name as 'due'] += us))
  const smoke = () => {
    // The size that is really used for a trial, where the parts begin and end elsewhere.
    const at = { ...run(), plan: SIZES.smoke, rejoins: [] as Run['rejoins'] }
    const due = (group: number, i: number) => (group === 0 ? 4_000_000 + i * 50_000 : group === 1 ? i * 1_000_000 + ([5, 6, 9, 10, 13, 14].includes(i) ? 25_000 : 0) : 21_000_000 + group * 50_000)
    at.messages = [240, 20, 1, 1, 1].flatMap((count, group) => Array.from({ length: count }, (_, i) => ({ group, i, id: `${group}-${i}`, due: due(group, i), sent: due(group, i), acknowledged: due(group, i) + 1000, arrived: Array(20).fill(quick) })))
    return at
  }

  it("is content with the plan's schedule, also when the server is slow", () => {
    expect(wrongTimes(run())).toEqual([])
    expect(wrongTimes(smoke())).toEqual([])
    // It answers nothing for 0.6 s: what was due then begins and arrives late, one after the other.
    const at = run()
    of(at, 0).slice(20, 33).forEach((row, n) => {
      const begun = of(at, 0)[20].due + 600_000 + n * 1000
      Object.assign(row, { sent: begun, acknowledged: begun + 900, arrived: [begun + 1500 - row.due, begun + 2000 - row.due] })
    })
    expect(wrongTimes(at)).toEqual([])
    expect(tooSlow(figuresOf(at))).toEqual([])
    expect(figuresOf(at).busy).toMatchObject({ late: 7, toLast: { max: 602 } })
  })

  it.each<[string, (at: Run) => unknown, string]>([
    ['all quiet messages together with a busy one', (at) => of(at, 1).slice(6, 18).forEach((row, n) => [1, 2].includes(n % 4) && move(row, -25_000)), 'message 7 of Group 1 was due 7000 ms after the first quiet one, not 7025'],
    ['one quiet message apart that should not be', (at) => move(of(at, 1)[20], 25_000), 'message 20 of Group 1 was due 20025 ms'],
    ['twice as many busy messages a second', (at) => of(at, 0).forEach((row) => move(row, -25_000 * row.i)), 'message 1 of Group 0 was due 6025 ms after the first quiet one, not 6050'],
    ['a busy part that began early', (at) => of(at, 0).forEach((row) => move(row, -1_000_000)), 'message 0 of Group 0 was due 5000 ms'],
    ['a last quiet part that began at once', (at) => of(at, 1).slice(18).forEach((row) => move(row, -500_000)), 'message 18 of Group 1 was due 17500 ms'],
    ['one busy message a little early', (at) => move(of(at, 0)[77], -3), 'message 77 of Group 0 was due'],
    ['a last message before the others were done', (at) => move(of(at, 2)[0], -8_000_000), 'the message of Group 2 was due before the ones ahead of it were done'],
    ['a message sent before it was due', (at) => (of(at, 0)[5].sent -= 1), 'message 5 of Group 0 was sent before it was due'],
    ['a confirmation before sending', (at) => (of(at, 0)[5].acknowledged -= 1001), 'message 5 of Group 0 was confirmed before it was sent'],
    ['a copy that arrived before sending', (at) => ((of(at, 0)[5].sent += 10_000), (of(at, 0)[5].acknowledged += 10_000)), 'message 5 of Group 0 arrived before it was sent'],
    ['two messages under way at once', (at) => (of(at, 0)[5].acknowledged += 50_000), 'message 6 of Group 0 was sent before the one ahead of it was confirmed'],
    ['copies that overtook each other', (at) => (of(at, 0)[5].arrived[1] += 50_003), 'message 6 of Group 0 arrived before the one ahead of it'],
    ['no time at all', (at) => (of(at, 0)[5].arrived[0] = NaN), 'message 5 of Group 0 has a time that is none'],
    ['a copy before the start', (at) => (of(at, 0)[5].arrived[0] = -1), 'message 5 of Group 0 has a time that is none'],
    ['a member that was hardly away', (at) => (at.rejoins[0].back = at.rejoins[0].left + 79_000), 'the reconnect of member 1 after 100 messages took 79 ms'],
    ['a member that left at another time', (at) => ((at.rejoins[1].left -= 5000), (at.rejoins[1].back -= 5000)), 'the reconnect of member 2 after 200 messages did not begin'],
    ['a member that got a message while it was away', (at) => ((of(at, 0)[100].arrived[0] = quick), (of(at, 0)[101].arrived[0] = quick)), 'the reconnect of member 1 after 100 messages ended after']
  ])('does not take for a measurement: %s', (_, spoil, problem) => {
    const at = run()
    spoil(at)
    expect(wrongTimes(at).join('\n')).toContain(problem)
    // Whoever only looks at the figures and targets sees it too.
    const figures = figuresOf(at)
    expect(figures.invalid.join('\n')).toContain(problem)
    expect(new Set(targetsOf({ plan: SIZES.full, figures, problems: { behind: [], slow: [] } }).map(({ result }) => result))).toEqual(new Set(['not established']))
  })

  const parts = () => [['before', 0], ['together', 6_000_000], ['after', 18_000_000], ['others', 24_000_000]].map(([name, began]) => ({ name: String(name), began: Number(began) }))

  it('is content when the parts begin on time or, behind a slow server, later', () => {
    expect(wrongParts({ ...run(), phases: parts() })).toEqual([])
    expect(wrongParts({ ...run(), phases: parts().map((one) => ({ ...one, began: one.began + 700_000 })) })).toEqual([])
  })

  it.each<[string, (phases: ReturnType<typeof parts>) => unknown, string]>([
    // As it was said once: with the confirmation of the last message of the part before.
    ['begins with the last message ahead of it', (phases) => (phases[1].began = 5_001_000), 'the part "together" began 999 ms early'],
    ['begins before the first message', (phases) => (phases[0].began = -250_000), 'the part "before" began 250 ms early'],
    ['ends early', (phases) => (phases[3].began = 23_001_000), 'the part "others" began 999 ms early'],
    ['is missing', (phases) => phases.splice(2, 1), 'the part "after" has no beginning']
  ])('sees a part that %s', (_, spoil, problem) => {
    const phases = parts()
    spoil(phases)
    expect(wrongParts({ ...run(), phases }).join('\n')).toContain(problem)
  })

  it.each<[string, (at: Run) => unknown]>([
    ['its quiet messages all together with a busy one', (at) => of(at, 1).slice(4, 16).forEach((row, n) => [1, 2].includes(n % 4) && move(row, -25_000))],
    ['another speed', (at) => of(at, 0).forEach((row) => move(row, -25_000 * row.i))]
  ])('does not take a small trial with %s for one either', (_, spoil) => {
    const at = smoke()
    spoil(at)
    expect(wrongTimes(at)).not.toEqual([])
  })

  /** The busy Group in the server's files. */
  const rows = () => [...[0, 1].map((n) => ({ id: `old-${n}`, text: `Earlier message ${n}, run abc` })), ...of(run(), 0).map(({ i, id }) => ({ id, text: say(0, i) }))].map((row, at) => ({ ...row, seq: at + 1, sender: 'Sender', device: 'pen' }))
  const wrong = (rows: object[]) => wrongRows({ plan, run: 'abc', group: 0, rows, messages: run().messages }).join('\n')

  it("is content with the server's files when they hold the same", () => {
    expect(wrong(rows())).toBe('')
    expect(wrongRows({ plan, run: 'abc', group: 2, rows: [{ seq: 1, id: '2-0', text: say(2, 0), sender: 'Sender', device: 'pen' }], messages: run().messages })).toEqual([])
  })

  it.each<[string, (rows: ReturnType<typeof rows>) => unknown, string]>([
    ['lost the last message', (rows) => rows.pop(), 'Group 0 has 241 messages, not 242'],
    ['lost an earlier message', (rows) => rows.shift(), 'Group 0 has 241 messages, not 242'],
    ['have nothing', (rows) => (rows.length = 0), 'Group 0 has 0 messages, not 242'],
    ['have two messages the other way round', (rows) => ([rows[5].text, rows[6].text] = [rows[6].text, rows[5].text]), 'as number 6'],
    ["have another Group's words", (rows) => (rows[9].text = say(1, 7)), 'Group 0 has "Group 1 message 7'],
    ['have a message under another ID', (rows) => (rows[4].id = 'x'), 'message 2 of Group 0 is there under another ID'],
    ['skip a number', (rows) => rows[241].seq++, 'as number 243'],
    ['have a message of somebody else', (rows) => (rows[3].sender = 'Member 1'), 'message 4 of Group 0 is from Member 1'],
    ['have one from another device', (rows) => (rows[3].device = 'other'), 'message 4 of Group 0 is from Sender, not from its writer']
  ])('sees that the files %s', (_, spoil, problem) => {
    const at = rows()
    spoil(at)
    expect(wrong(at)).toContain(problem)
  })

  it('counts a message as in time only when everyone has it 300 ms after it was due', () => {
    const at = run()
    const busy = of(at, 0)
    busy[0].arrived = [300_000, 10]
    busy[1].arrived = [10, 300_001]
    // The server kept its sender waiting. It took 5 ms from there, and that is not what a person waited.
    busy[2].sent = busy[2].due + 400_000
    busy[2].arrived = [405_000, 405_000]
    const { busy: seen } = figuresOf(at)
    expect(seen).toMatchObject({ messages: 240, late: 2, lateCopies: 3, everyoneInTime: 99.16, toLast: { p50: 5, max: 405 }, startedLate: { p99: 0, max: 400 } })
  })

  it('never rounds one late message away', () => {
    const at = run()
    const many = { ...plan, together: 1800 }
    at.messages = Array.from({ length: 36_000 }, (_, i) => ({ ...at.messages[0], i, id: String(i) })).concat(of(at, 1), of(at, 2))
    at.messages[7].arrived = [1, 300_001]
    expect(figuresOf({ ...at, plan: many }).busy.everyoneInTime).toBe(99.99)
  })

  it.each<[string, (at: Run) => { arrived: number[] }[]]>([
    ['the busy Group', (at) => of(at, 0)],
    ['the quiet Group before', (at) => of(at, 1).slice(0, 6)],
    ['the quiet Group beside the busy one', (at) => of(at, 1).slice(6, 18)],
    ['the quiet Group after', (at) => of(at, 1).slice(18)],
    ['the other Groups', (at) => of(at, 2)]
  ])('fails when more than 5 of 100 messages are late in %s', (name, some) => {
    const at = run()
    const messages = some(at)
    const slow = (count: number) => {
      for (const one of messages.slice(0, count)) one.arrived[1] = 301_000
      return tooSlow(figuresOf(at))
    }
    expect(slow(Math.floor(messages.length * 0.05))).toEqual([])
    expect(slow(Math.floor(messages.length * 0.05) + 1)).toEqual([expect.stringContaining(`in ${name}, `)])
  })

  it('tells whether the quiet Group is slower when it sends together with the busy one', () => {
    const at = run()
    for (const i of [6, 9, 10, 13, 14, 17]) of(at, 1)[i].arrived[1] = quick + 10_000
    expect(figuresOf(at).quietBesideBusy).toMatchObject({ together: { messages: 6, nearestBusySendMs: 0 }, between: { messages: 6, nearestBusySendMs: 25 }, foursCompared: 3, foursSlowerTogether: 3, medianDifferenceMs: 10 })
  })

  it('tells how a listener that came back caught up', () => {
    const { reconnects } = figuresOf(run())
    expect(reconnects).toMatchObject({ count: 2, devices: 2, away: { p50: 120 }, sentMeanwhile: 4, withoutReturning: { toLast: { max: 5 } } })
    expect(reconnects.after.map(({ messages, returningWasLast, toLast }) => [messages, returningWasLast, toLast.max])).toEqual([[2, 2, 76], [2, 2, 26], [2, 1, 5], [2, 1, 5]])
  })

  it('does not count a device again that comes back again', () => {
    const at = run()
    at.rejoins.push({ ...at.rejoins[0], after: 300 })
    const figures = figuresOf(at)
    expect(figures.reconnects).toMatchObject({ count: 3, devices: 2 })
    const [, sending] = targetsOf({ plan: SIZES.full, figures: { ...figures, invalid: [] }, problems: { behind: [], slow: [] } })
    expect(sending.seen).toContain('2 devices came back 3 times')
  })

  it('does not take a load for one that the clients could not make', () => {
    const at = run()
    for (const [group, rate] of [[0, 20], [1, 1]]) {
      of(at, group)[10].sent += 1_000_000
      expect(behind(at)).toEqual([])
      of(at, group)[10].sent += 1
      expect(behind(at)).toEqual([expect.stringContaining(`did not get ${rate} a second`)])
      of(at, group)[10].sent -= 1_000_001
    }
  })

  const results = (size: object, problems: { behind: string[]; slow: string[] }) => targetsOf({ plan: size as typeof SIZES.full, figures: figuresOf(run()), problems }).map(({ result }) => result)
  const fine = { behind: [], slow: [] }

  it('meets a target of the plan only at its full size, and never one it did not try', () => {
    const open = Array(8).fill('not established')
    expect(results(SIZES.full, fine)).toEqual(['met', 'met', 'met', ...open])
    expect(results(SIZES.full, { ...fine, slow: ['slow'] })).toEqual(['met', 'met', 'missed', ...open])
    // In time, but not under the load of the plan.
    expect(results(SIZES.full, { ...fine, behind: ['late'] })).toEqual(['met', 'missed', 'not established', ...open])
    expect(results(SIZES.full, { behind: ['late'], slow: ['slow'] })).toEqual(['met', 'missed', 'missed', ...open])
    for (const smaller of [SIZES.smoke, ...Object.entries(SIZES.full).map(([name, value]) => ({ ...SIZES.full, [name]: value - 1 }))]) expect(new Set(results(smaller, fine))).toEqual(new Set(['not established']))
  })

  it('says what was missed and what is open, and never that such a run has passed', () => {
    const figures = figuresOf(run())
    const said = (report: object) => loadSummary({ problem: 'too slow', seconds: 9, messages: 265, copies: 530, size: 'full', figures, ...report }).join('\n')
    const missed = said({ result: 'failed', targets: targetsOf({ plan: SIZES.full, figures, problems: { ...fine, slow: ['slow'] } }) })
    expect(missed).toContain('FAILED: too slow')
    expect(missed).toMatch(/MISSED: 95 of 100/)
    expect(missed).toMatch(/NOT ESTABLISHED[^]*second server/)
    expect(missed).not.toContain('PASSED')
    expect(said({ result: 'passed', size: 'smoke', targets: targetsOf({ plan, figures, problems: fine }) })).toMatch(/^PASSED[^]*establishes none/)
    expect(said({ result: 'failed', figures: null, targets: null })).toBe('FAILED: too slow')
  })

  it('gives each part cores of its own', () => {
    const cores = (count: number) => Array.from({ length: count }, (_, cpu) => ({ cpu, siblings: [cpu, cpu + count] }))
    const cpus = (parts: ReturnType<typeof shareCores>) => [parts.quiet, parts.clients, parts.server].map((part) => part.map(({ cpu }: { cpu: number }) => cpu))
    expect(cpus(shareCores(cores(16)))).toEqual([[0, 1, 2, 3], [4, 5, 6, 7], [8, 9, 10, 11]])
    expect(() => shareCores(cores(11))).toThrow(Missing)
    expect(cpus(shareCores(cores(11), { fewer: true }))).toEqual([[0, 1, 2], [3, 4, 5], [6, 7, 8]])
    expect(() => shareCores(cores(2), { fewer: true })).toThrow(Missing)
  })

  it('tells what the server used of its cores from what others did there', () => {
    const reading = (seconds: number) => ({ seconds, residentMiB: 100 + seconds, residentPeakMiB: 200 + seconds, addressPeakMiB: 900, threads: 13, openFiles: 5000 })
    const at = (at: number, phase: string, server: number, busy: number) => ({ at, phase, load: at, server: reading(server), clients: reading(0), serverCores: busy, besideServerCores: 0 })
    const seen = used([at(0, 'connecting', 0, 0), at(10, 'together', 50, 60), at(12, 'together', 51, 61), at(14, 'together', 54, 68), at(16, 'after', 99, 199)], 'together')
    expect(seen).toMatchObject({ server: { cores: { average: 1, highest: 1.5 }, residentPeakMiB: 299, residentAtStartMiB: 150, residentAtEndMiB: 154 }, othersOnServerCores: { average: 1, highest: 2 }, computerLoad: { lowest: 0, highest: 16 } })
  })

  describe.runIf(onLinux)('the server', () => {
    /** A real program in the server's place, and what the run has heard of it. */
    const program = (script = 'exec sleep 30') => {
      const process = start('/bin/sh', ['-c', script])
      const ending = new AbortController()
      return { process, ending, stop: watchOver({ process, stop: () => process.stop(1000) }, ending) }
    }

    it.each([
      ['is killed', 'SIGKILL', 'SIGKILL'],
      ['is asked to end by somebody else', 'SIGTERM', 'SIGTERM']
    ] as const)('ends the run when it %s', async (_, signal, how) => {
      const { process, ending } = program()
      process.child.kill(signal)
      await process.ended
      expect(ending.signal.reason?.message).toBe(`the server ended by itself (${how})`)
    })

    it('ends the run when it stops without an error, too', async () => {
      const { process, ending } = program('exit 0')
      await process.ended
      expect(ending.signal.reason?.message).toBe('the server ended by itself (status 0)')
    })

    it('may end when the bench asks it to', async () => {
      const { ending, stop } = program()
      await stop()
      await stop()
      expect(ending.signal.aborted).toBe(false)
    })

    it('has not ended as asked when it had just ended by itself', async () => {
      const { process, stop } = program()
      process.child.kill('SIGKILL')
      await expect(stop()).rejects.toThrow('by itself or by force (SIGKILL)')
    })

    it('does not hide what ended the run before', async () => {
      const { process, ending } = program()
      ending.abort(new Failed('a copy is missing'))
      process.child.kill('SIGKILL')
      await process.ended
      expect(ending.signal.reason.message).toBe('a copy is missing')
    })
  })

  it('needs no npm package', () => {
    const folder = mkdtempSync(join(tmpdir(), 'groups-bench-test-'))
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
    // A checkout without node_modules, neither in it nor above it.
    for (const path of ['package.json', 'scripts/groups-bench', 'src/mms/bots/supervisor/processScope.ts']) cpSync(resolve(path), join(folder, path), { recursive: true })
    const script = "await import('./scripts/groups-bench/builds.mjs'); await import('./scripts/groups-bench/load.mjs'); await import('ws').then(() => console.log('ws'), () => console.log('no ws'))"
    expect(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: folder, encoding: 'utf8', timeout: 15_000 }).trim()).toBe('no ws')
  })

  it.runIf(onLinux).each([
    ['names what the clients found wrong', 'echo phase before; echo "PROBLEM member 2 of Group 0 misses one" >&2; exit 1', /^member 2 of Group 0 misses one$/],
    ['does not take clients that ended early for done', 'echo phase before', /^the clients ended early/]
  ])('%s', async (_, script, problem) => {
    const clients = new Clients(['/bin/sh', '-c', script], { log: () => {} })
    onTestFinished(() => clients.stop())
    await clients.reached('phase before', 5000)
    await expect(clients.reached('phase together', 5000)).rejects.toThrow(problem)
  })
})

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
    expect([world.asked, world.named, world.ended]).toEqual([[], asksName, ['emulator-5600', 'its adb']])
  })

  it.each([
    ['its emulator has crashed', (at: ReturnType<typeof computer>) => (at.children[0].running = false)],
    ['its port belongs to another process', (at: ReturnType<typeof computer>) => (at.children[0].own = false)],
    ['another emulator answers under the name', (at: ReturnType<typeof computer>) => at.appear('emulator-5600', 'somebody else')],
    ['its own adb has ended', (at: ReturnType<typeof computer>) => at.endPrivate()]
  ])('gets no command any more once %s', async (_, lose) => {
    const at = computer()
    const mine = at.phone()
    await mine.start()
    const before = at.asked.length
    lose(at)
    for (const use of useOf(mine)) await expect(use()).rejects.toThrow()
    await mine.stop()
    expect(at.asked.slice(before)).toEqual([])
    expect(at.world.privates.size).toBe(0)
  })

  // The moment that no check before a command can cover: it has been checked and is on its way.
  const commands: [string, (phone: Phone) => Promise<unknown>][] = [
    ['uninstall com.ryspa.mousse.client', (phone) => phone.install('a.apk')],
    ['install a.apk', (phone) => phone.install('a.apk')],
    ['shell settings put global window_animation_scale 0', (phone) => phone.start()],
    ['shell input tap 4 4', (phone) => phone.tap('Send')],
    ['shell am force-stop com.ryspa.mousse.client', (phone) => phone.closeApp()],
    ['exec-out screencap -p', (phone) => phone.picture(join(tmpdir(), 'groups-bench-no-picture', 'x.png'))]
  ]
  const moments: [string, boolean, (at: ReturnType<typeof computer>) => void][] = [
    ["everybody's adb starts anew and gives its number to a phone", true, (at) => at.restartShared()],
    ['its own adb starts anew', false, (at) => (at.restartShared(), at.endPrivate())],
    ['its emulator ends and another takes the port', false, (at) => ((at.children[0].running = false), at.appear('emulator-5600', 'somebody else'))]
  ]
  it.each(moments.flatMap(([when, arrives, happen]) => commands.map(([command, act]) => ({ command, when, arrives, happen, act }))))('alone can get "$command" when just before it $when', async ({ command, arrives, happen, act }) => {
    const at = computer()
    const mine = at.phone()
    if (!command.includes('settings')) await mine.start()
    let happened = 0
    at.world.before = (next) => {
      if (next === command && !happened++) happen(at)
    }
    const result = await act(mine).then(() => 'done', (error) => error.message)
    expect(happened).toBe(1)
    expect(at.asked.includes(command)).toBe(arrives)
    if (!arrives) expect(result).toContain("no device '1'")
    expect(at.strayed).toEqual([])
    await mine.stop()
    expect(at.world.privates.size).toBe(0)
  })

  it('is not used through an adb that knows another device too', async () => {
    const at = computer({ others: 1 })
    const mine = at.phone()
    mine.privateEnv.ADB_EMU = '1'
    await expect(mine.start()).rejects.toThrow('a device that is not its own')
    await mine.stop()
    expect(at.asked).toEqual([])
  })

  it('is not started as the fourth, also when two runs start together', async () => {
    const world = computer({ others: 2, listedAfter: 20 })
    const starts = await Promise.allSettled([world.phone('a1').start(), world.phone('b2').start()])
    expect(starts.map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
    expect((starts[1] as PromiseRejectedResult).reason).toBeInstanceOf(Missing)
    expect(world.children.filter(({ serial }) => serial.startsWith('emulator-'))).toHaveLength(1)
  })

  it('makes room when something else started one meanwhile', async () => {
    const world = computer({ others: 2, listedAfter: 20 })
    const start = world.phone().start()
    setTimeout(() => world.appear('emulator-5570', 'somebody else'), 5)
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

it.runIf(onLinux)('a connection belongs to the program that has it, also one that a program of the bench started', async () => {
  const server = createServer().listen(0, '127.0.0.1')
  onTestFinished(() => void server.close())
  await vi.waitFor(() => expect(server.listening).toBe(true))
  const { port } = server.address() as AddressInfo
  const come = new Promise<void>((resolve) => server.once('connection', (socket) => (socket.on('error', () => {}), resolve())))
  const script = `require('node:net').connect(${port}, '127.0.0.1')`
  // The shell waits for the one that connects.
  const one = start('/bin/sh', ['-c', `"$0" -e "${script}"; true`, process.execPath])
  const other = start('/bin/sleep', ['60'])
  await come
  expect(connected(one.child.pid, port)).toEqual(['node'])
  expect(connected(other.child.pid, port)).toEqual([])
  expect(connected(one.child.pid, 1)).toEqual([])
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
        await mine.install('a.apk')
      },
      cleanUp: { 'the emulator': () => ((commands = world.asked.length), mine.stop()) }
    })
    await sleep(30)
    expect([error?.message, trouble, world.ended]).toEqual(['interrupted', [], ['emulator-5600', 'its adb']])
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
  /** Whether it still runs. A dead one stays in the table until its parent collects it, and is no longer alive. */
  const alive = (pid: number) => {
    try {
      return !/^[ZX]/.test(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!)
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
    await vi.waitFor(() => expect(said).toMatch(/^\d+$/m), soon)
    const helper = parseInt(/^\d+$/m.exec(said)![0])
    if (!script.includes('exec') && !script.includes('trap')) await vi.waitFor(() => expect(program.running()).toBe(false), soon)
    expect(alive(helper)).toBe(true)
    await program.stop(100)
    expect([program.running(), alive(helper)]).toEqual([false, false])
  })

  it('has ended when all that is left of it is a dead helper nobody collects', async () => {
    let said = ''
    // The helper's parent leaves the group and goes on, and never asks what became of it.
    const program = start('/bin/sh', ['-c', "/bin/sh -c 'sleep 30 & echo $! $$; exec /usr/bin/setsid sleep 10 >/dev/null 2>&1' &"], (text) => (said += text))
    await vi.waitFor(() => expect(said).toMatch(/^\d+ \d+$/m), { timeout: 5000, interval: 5 })
    const [helper, parent] = /^\d+ \d+$/m.exec(said)![0].split(' ').map(Number)
    onTestFinished(() => void process.kill(parent))
    // The helper ends only once the parent has left, however long that takes: `stop` ends what still runs in the group.
    const group = (pid: number) => Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[2])
    await vi.waitFor(() => expect(group(parent)).not.toBe(program.child.pid), { timeout: 5000, interval: 5 })
    process.kill(helper)
    await vi.waitFor(() => expect([program.running(), alive(helper)]).toEqual([false, false]), { timeout: 5000, interval: 5 })
    // It is still there, so its group is too.
    expect(process.kill(-program.child.pid!, 0)).toBe(true)
    await program.stop(100)
  })
})

describe.runIf(onLinux)('the builds of a checkout', () => {
  /** Work that goes on until it is told to end. */
  function working(how: 'use' | 'change', file: string) {
    let end = () => {}
    let begun = () => {}
    const started = new Promise<void>((resolve) => (begun = resolve))
    const done = withBuilds(how, () => (begun(), new Promise<void>((resolve) => (end = resolve))), file)
    onTestFinished(() => (end(), done.catch(() => {})))
    return { started: Promise.race([started, done]), end: () => (end(), done) }
  }
  let folder: string
  beforeEach(() => (folder = mkdtempSync(join(tmpdir(), 'groups-bench-test-'))))
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  it('are not prepared while a run uses them, which others may do too', async () => {
    const file = join(folder, 'one')
    const first = working('use', file)
    await first.started
    const second = working('use', file)
    await second.started
    await first.end()
    const nothing = vi.fn(async () => {})
    await expect(withBuilds('change', nothing, file)).rejects.toThrow(Missing)
    expect(nothing).not.toHaveBeenCalled()
    await withBuilds('change', nothing, join(folder, 'of another checkout'))
    await second.end()
    await withBuilds('change', nothing, file)
    expect(nothing).toHaveBeenCalledTimes(2)
  })

  it('are not used while they are prepared, and free again when that fails', async () => {
    const file = join(folder, 'one')
    const preparing = working('change', file)
    await preparing.started
    const nothing = vi.fn(async () => {})
    for (const how of ['use', 'change'] as const) await expect(withBuilds(how, nothing, file)).rejects.toThrow(Missing)
    expect(nothing).not.toHaveBeenCalled()
    await preparing.end()
    await expect(withBuilds('change', () => Promise.reject(new Failed('a build failed')), file)).rejects.toThrow('a build failed')
    await withBuilds('use', nothing, file)
    expect(nothing).toHaveBeenCalledOnce()
  })
})

describe('the command line', () => {
  // Without an Android SDK, so that one that gets through ends at once and says so.
  const bench = (...args: string[]) =>
    spawnSync(process.execPath, [resolve('scripts/groups-bench.mjs'), ...args], { encoding: 'utf8', timeout: 15_000, env: { ...process.env, ANDROID_HOME: join(tmpdir(), 'no-such-sdk') } })

  it.each([[[]], [['constructor']], [['toString']], [['']], [['run', 'run']], [['run', '--fault', '']], [['run', '--fault=']], [['run', '--avd', '']], [['prepare', '--phone', '']], [['prepare', '--only', '']], [['run', '--only', 'keys']], [['prepare', '--managed']], [['run', '--smoke']], [['load', '--managed']], [['load', '--avd', 'one']], [['load', '--fault', '']]])('says how it is used for %j', (args) => {
    const { status, stderr } = bench(...args)
    expect(stderr).toMatch(/^Usage:/)
    expect(status).toBe(2)
  })

  it.runIf(onLinux).each([
    [['run', '--fault', 'constructor'], '--fault takes phone-cut-off or lost-history on a private server'],
    [['run', '--fault', 'lost-history '], '--fault takes phone-cut-off or lost-history on a private server'],
    [['run', '--fault', 'old-passes'], '--fault takes phone-cut-off or lost-history on a private server'],
    [['run', '--managed', '--fault', 'phone-cut-off'], '--fault takes lost-history or old-passes on a managed server'],
    [['run', '--sends', '--fault', 'lost-history'], '--fault takes never-mended or sent-twice or other-group on a private server with --sends'],
    [['run', '--fault', 'sent-twice'], '--fault takes phone-cut-off or lost-history on a private server'],
    [['load', '--fault', 'constructor'], '--fault takes stalls or stray under load'],
    [['load', '--smoke', '--fault', 'lost-history'], '--fault takes stalls or stray under load'],
    [['prepare', '--only', 'constructor'], '--only takes desktop, server, phone, keys, managed, load']
  ])('refuses %j', (args, problem) => {
    const { status, stderr } = bench(...args)
    expect([status, stderr.trim()]).toEqual([2, problem])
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
    ['failed', { unmet: [{}] }],
    ['not run', { error: new Missing('no emulator') }]
  ])('is "%s" for %o', (result, ended) => {
    expect(outcome({ trouble: [], ...ended })).toMatchObject({ result, cleanedUp: true })
  })

  it('names what ended the run, or the fault nothing noticed, before what the apps do not meet', () => {
    const unmet = [{}, {}]
    expect(outcome({ trouble: [], unmet, error: new Failed('a message is missing') }).problem).toBe('a message is missing')
    expect(outcome({ trouble: [], unmet, fault: 'broken on purpose' }).problem).toBe('nothing noticed the fault: broken on purpose')
    expect(outcome({ trouble: [], unmet }).problem).toContain('do not meet what they should in 2 cases')
  })

  it('says what the apps do not meet, and never that such a run has passed', () => {
    const unmet = [{ device: 'phone app', requirement: 'It is kept', message: 'Message 24', seen: 'Gone', issue: 'https://example.invalid/1' }]
    const said = (more: object) => summary({ seconds: 5, server: 'private', messages: 25, arrived: 23, unmet, ...outcome({ trouble: [], unmet }), ...more }).join('\n')
    expect(said({})).toMatch(/^FAILED: the scenario ran to its end.*\n25 messages were written, and 23 arrived\.\nNOT MET by the phone app: It is kept\.\n {2}Message 24: Gone\.\n {2}https:\/\/example\.invalid\/1$/)
    expect(said({})).not.toContain('PASSED')
    expect(said({ messages: null, arrived: null })).toContain('there may be more')
    expect(said({ result: 'passed', unmet: [] })).toBe('PASSED in 5 s: 25 messages, each once, in order, under its sender')
    expect(said({ result: 'passed', unmet: [], server: 'managed' })).toContain('not through an app')
  })
})

it.runIf(onLinux).each([[undefined], ['x86_64-unknown-linux-gnu'], ['aarch64-unknown-linux-gnu']])('a program built with CARGO_BUILD_TARGET=%s is the one that was just built', async (preset) => {
  const folder = mkdtempSync(join(tmpdir(), 'groups-bench-test-'))
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
  // A made-up cargo that puts what it builds where the real one does: under the target, if any is named to it.
  writeFileSync(join(folder, 'cargo'), `#!/bin/sh
target=$CARGO_BUILD_TARGET
while [ $# -gt 0 ]; do case $1 in --target) target=$2;; --target-dir) into=$2;; -p) name=$2;; esac; shift; done
mkdir -p "$into/$target/debug" && echo new > "$into/$target/debug/$name"
`)
  chmodSync(join(folder, 'cargo'), 0o700)
  mkdirSync(join(folder, 'built/debug'), { recursive: true })
  writeFileSync(join(folder, 'built/debug/helper'), 'old\n')
  const env = { PATH: folder + ':/usr/bin:/bin', ...(preset && { CARGO_BUILD_TARGET: preset }) }
  const built = await cargo('helper', { source: folder, folder: join(folder, 'built'), env, log: join(folder, 'log') })
  expect(readFileSync(built, 'utf8')).toBe('new\n')
})

it('builds of different protocol commits do not run together', () => {
  const pinned = { spaces: 'a'.repeat(64), net: 'b'.repeat(40) }
  const same = { sources: pinned }
  const apps = ['desktop', 'server', 'phone', 'keys']
  expect(disagreeing({ desktop: same, server: same, phone: same, keys: {} }, pinned, apps)).toEqual([])
  const builds = { desktop: same, server: { sources: { ...pinned, spaces: 'c'.repeat(64) } }, phone: {} }
  expect(disagreeing(builds, pinned, apps).join('\n')).toMatch(/^server has mousse-spaces cccccccccccc, not aaaaaaaaaaaa\nphone has mousse-spaces of an unknown commit/)
  // What a run does not use does not count, and what it uses beside the apps does.
  expect(disagreeing(builds, pinned, ['desktop'])).toEqual([])
  expect(disagreeing({ desktop: same, server: same, phone: same, managed: {} }, pinned, [...apps, 'managed']).join('\n')).toMatch(/^managed has mousse-spaces of an unknown commit/)
})

describe('the stand-in for Mousse Plus', () => {
  const bytes = (hex: string) => Buffer.from(hex, 'hex')
  const of = (fields: Record<number, unknown>) => new Map(Object.entries(fields).map(([key, value]) => [Number(key), value]))

  it('writes a pass as the Spaces server and clients read it', () => {
    // `valid_open` of mousse-spaces spec/vectors/pass-v1.json at 3275ee5.
    const record =
      'b001756d6f757373652d7370616365732d706173732d763102482bad0fd610d99eae03500101010101010101010101010101010104505a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a0558204e4e'
      + '4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e060107582070707070707070707070707070707070707070707070707070707070707070700858207272358925'
      + '75dc68a1db851287f453e58b458acd43bfae6dd57aaf295e9fb64409646f70656e0a1b000001a3185c50000b1b000001a3185e24c00c6466756c6c0da3011832021a4000000003000e0110'
      + '5820e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e01150b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0'
    const issuer = { ...makeIssuer(), id: bytes('2bad0fd610d99eae') }
    const envelope = decodeCbor(signPass({
      issuer, limits: { members: 50, bytes: 2 ** 30, historyDays: 0 }, passId: Buffer.alloc(16, 0x01), space: Buffer.alloc(16, 0x5a), nodeId: Buffer.alloc(32, 0x4e), epoch: 1,
      personRef: Buffer.alloc(32, 0x70), purpose: 'open', issuedAt: 1_800_000_000_000, expires: 1_800_000_120_000, endpointRef: Buffer.alloc(32, 0xe0), boot: Buffer.alloc(16, 0xb0),
      deviceKey: bytes('0451a7580833898ea1b183cbd7350a4099078c6ef1c1e18e970cd7683035f25e7d0110522712b0b5a7cff081685486984a94e6831edac46e7360fa9d834a7a81a1')
    }))
    expect(envelope.get(1).toString('hex')).toBe(record)
    expect(signedBy(issuer.public, envelope.get(1), envelope.get(2))).toBe(true)
    expect(signedBy(makeIssuer().public, envelope.get(1), envelope.get(2))).toBe(false)
    // Its readers take the keys in rising order only.
    expect(encodeCbor(new Map([[2, 5], [1, 6]])).toString('hex')).toBe('a201060205')
  })

  /** A managed server as far as its parent sees it. */
  function node() {
    const state = { on: true, begun: false, members: new Map<string, string>(), bots: new Map<string, Buffer>() }
    return {
      state, nodeId: Buffer.alloc(32, 1), boot: Buffer.alloc(16, 1), port: 4000, key: '04' + '00'.repeat(64),
      ask: async () => of({
        5: [...state.members].map(([person, role]) => of({ 1: bytes(person), 2: role })),
        6: [...state.bots].map(([hash, owner]) => of({ 1: bytes(hash), 2: owner }))
      }),
      running: () => state.on, initialized: async () => state.begun, members: async () => state.members, assign: async () => {}, stage: async () => {}
    }
  }
  async function parent() {
    const plus = new Plus({ people: ['Mina', 'Jo'] })
    const server = node()
    await plus.start(server)
    onTestFinished(() => plus.stop())
    /** One request of an app: the status and the answer. */
    async function ask(path: string, body?: Buffer, token?: string) {
      const answer = await fetch(plus.url + path, { method: body ? 'POST' : 'GET', body: body && new Uint8Array(body), headers: { 'mousse-plus-api': '1.0', ...(token && { authorization: 'Bearer ' + token }) } })
      return { status: answer.status, said: decodeCbor(Buffer.from(await answer.arrayBuffer())) }
    }
    return { plus, server, ask }
  }

  const newKey = () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    return { privateKey, public: publicKey.export({ type: 'spki', format: 'der' }).subarray(-65) }
  }

  it('lets in the device whose code was approved, by its own key, and nobody else', async () => {
    const { plus, ask } = await parent()
    const [mine, other] = [newKey(), newKey()]
    const { said: link } = await ask('/v1/link/start', encodeCbor(of({ 1: mine.public })))
    const poll = (key = mine) => ask('/v1/link/poll', signRecord(of({ 1: 'mousse-plus-link-v1', 2: link.get(1) }), key.privateKey))
    expect((await poll()).said.get(1)).toBe(0)
    expect(() => plus.approve({ person: 'Mina', device: 'desktop app', code: 'AAAA-AAAA' })).toThrow(Failed)
    plus.approve({ person: 'Mina', device: 'desktop app', code: link.get(2) })
    expect((await poll(other)).status).toBe(401)
    const { said: approved } = await poll()
    const endpoint = approved.get(2)
    // The app keeps apart what belongs to different accounts by this name.
    expect(approved.get(3)).toBe('mina@example.invalid')
    const token = (audience: string, key = mine) => ask('/v1/token', signRecord(of({ 1: 'mousse-plus-token-v1', 2: endpoint, 3: audience }), key.privateKey))
    expect((await token('https://api.mousse.work')).status).toBe(400)
    expect((await token(plus.url, other)).status).toBe(401)
    const bearer = (await token(plus.url)).said.get(1)
    expect((await ask('/v1/account', undefined, bearer)).status).toBe(200)
    expect((await ask('/v1/account', undefined, 'another')).status).toBe(401)
    expect((await ask('/v1/relays', undefined, bearer)).status).toBe(404)
    // What nobody signed in for is nobody's request.
    expect(plus.requests).toEqual([{ from: 'desktop app', path: '/v1/account' }, { from: 'desktop app', path: '/v1/relays' }])
  })

  describe('the sign-in of the desktop app', () => {
    /** The real `makeHostedGroup` in a window whose app waits for `link`. Its controls do nothing. */
    async function signIn(link: (plus: { url: string }, start: () => Promise<string>) => Promise<object | undefined>) {
      const { plus, ask } = await parent()
      const start = async () => (await ask('/v1/link/start', encodeCbor(of({ 1: newKey().public })))).said.get(2)
      const home = mkdtempSync(join(tmpdir(), 'groups-bench-test-'))
      onTestFinished(() => rmSync(home, { recursive: true, force: true }))
      const desktop = new Desktop({ home, log: () => {}, managed: { client: 'client', helper: 'helper' } })
      desktop.env.MOUSSE_NET_PLUS_URL = plus.url
      const status = { on: true, plus: { link: await link(plus, start) } }
      const window = { mousse: { platformRequest: { request: async (method: string) => (method === 'netEngine.status' ? status : undefined) } } }
      Object.assign(desktop, { click: async () => {}, fill: async () => {}, field: async () => 'an invite link', js: (expression: string) => new Function('window', 'return ' + expression)(window) })
      const making = desktop.makeHostedGroup('Tide bench', (code: string) => plus.approve({ person: 'Mina', device: 'desktop app', code }))
      const approved = () => [...plus.links.values()].filter((one) => one.endpoint).map(({ code, endpoint }) => [code, endpoint.name])
      return { plus, making, approved }
    }

    it('is the one approved, whichever others wait', async () => {
      let mine = ''
      const { making, approved } = await signIn(async (plus, start) => {
        await start()
        mine = await start()
        await start()
        return { userCode: mine, verifyUrl: plus.url + '/link' }
      })
      expect(await making).toBe('an invite link')
      expect(approved()).toEqual([[mine, 'desktop app']])
    })

    it.each<[string, Parameters<typeof signIn>[0], string]>([
      ['the stand-in does not know its code', async (plus, start) => (await start(), { userCode: 'BBBBBBBB', verifyUrl: plus.url + '/link' }), 'no sign-ins wait'],
      ['it waits for one somewhere else', async (_, start) => ({ userCode: await start(), verifyUrl: 'http://127.0.0.1:1/link' }), 'not at the Plus stand-in'],
      ['it has no code', async (plus, start) => (await start(), { userCode: '', verifyUrl: plus.url + '/link' }), 'not at the Plus stand-in']
    ])('is approved for nobody when %s', async (_, link, problem) => {
      const { making, approved } = await signIn(link)
      await expect(making).rejects.toThrow(problem)
      expect(approved()).toEqual([])
    })

    it('is approved for nobody when it does not wait, or two wait with one code', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      onTestFinished(() => void vi.useRealTimers())
      const { plus, making, approved } = await signIn(async (_, start) => (await start(), undefined))
      const failed = expect(making).rejects.toThrow('the desktop app waits for its sign-in: not within 30 s')
      await vi.advanceTimersByTimeAsync(31_000)
      await failed
      const [[id, one]] = plus.links
      plus.links.set(id + 'another', { ...one })
      expect(() => plus.approve({ person: 'Mina', device: 'desktop app', code: one.code })).toThrow('2 sign-ins wait')
      expect(approved()).toEqual([])
    })
  })

  describe('a Group that is reserved', () => {
    /** Asks for the place of one Group, over and over the same. `fails`: the call of the server that fails once. */
    async function reserving(fails?: 'assign' | 'stage') {
      const { plus, server } = await parent()
      const calls: string[] = []
      let go = () => {}
      const held = new Promise<void>((resolve) => (go = resolve))
      for (const name of ['assign', 'stage'] as const)
        server[name] = async () => {
          calls.push(name)
          await held
          if (name === fails && calls.filter((one) => one === name).length === 1) throw new Error('a controlled failure')
        }
      const mina = plus.device({ person: 'Mina', device: 'desktop app' })
      const [creation, deviceKey] = [randomBytes(16), Buffer.alloc(65, 4)]
      const listed = async () => (await plus.list(mina, new Map())).get(1).length
      return { calls, go, listed, reserve: () => plus.reserve(mina, of({ 1: creation, 2: deviceKey })) }
    }

    it('is prepared once and then the same for everyone who asks, also at the same time', async () => {
      const { calls, go, listed, reserve } = await reserving()
      const answered = vi.fn()
      const both = [reserve(), reserve()].map((one) => one.then((answer) => (answered(), answer)))
      await sleep(20)
      expect([answered.mock.calls.length, await listed()]).toEqual([0, 0])
      go()
      const answers = [...(await Promise.all(both)), await reserve()]
      expect(new Set(answers.map((answer) => answer.get(1).toString('hex'))).size).toBe(1)
      expect(answers.map((answer) => answer.get(2))).toEqual(['reserved', 'reserved', 'reserved'])
      expect([calls, await listed()]).toEqual([['assign', 'stage'], 1])
    })

    it.each(['assign', 'stage'] as const)('is never said to be there once its "%s" has failed', async (fails) => {
      const { go, listed, reserve } = await reserving(fails)
      const both = Promise.allSettled([reserve(), reserve()])
      go()
      expect((await both).map(({ status }) => status)).toEqual(['rejected', 'rejected'])
      await expect(reserve()).rejects.toThrow('a controlled failure')
      expect(await listed()).toBe(0)
    })
  })

  /** Mina's Group, made with her first device and not begun yet. */
  async function group() {
    const { plus, server } = await parent()
    const mina = plus.device({ person: 'Mina', device: 'desktop app' })
    const jo = plus.device({ person: 'Jo', device: 'phone app' })
    const [creation, deviceKey, otherKey] = [randomBytes(16), Buffer.alloc(65, 4), Buffer.alloc(65, 5)]
    const space = (await plus.reserve(mina, of({ 1: creation, 2: deviceKey }))).get(1)
    const pass = async (from: typeof mina, purpose: string, key = deviceKey) => {
      const fields = of({ 1: randomBytes(16), 2: space, 3: key, 4: purpose, 5: creation })
      return decodeCbor(decodeCbor((await plus.resolve(from, fields)).get(4)).get(1))
    }
    return { plus, server, mina, jo, pass, otherKey, space }
  }

  it('gives a pass only to who may have it', async () => {
    const { plus, server, mina, jo, pass, otherKey } = await group()
    await expect(pass(mina, 'open')).rejects.toThrow('conflict')
    await expect(pass(mina, 'initialize', otherKey)).rejects.toThrow('not_found')
    await expect(pass(jo, 'initialize')).rejects.toThrow('not_found')
    expect((await pass(mina, 'initialize')).get(9)).toBe('initialize')
    server.state.begun = true
    await expect(pass(mina, 'initialize')).rejects.toThrow('conflict')
    await expect(pass(jo, 'open')).rejects.toThrow('not_found')
    expect((await plus.list(jo, new Map())).get(1)).toEqual([])
    // Jo is let in, and the server says so by the reference in the pass Jo asked with.
    const asked = await pass(jo, 'join', otherKey)
    server.state.members.set(asked.get(7).toString('hex'), 'member')
    await expect(pass(jo, 'join', otherKey)).rejects.toThrow('conflict')
    expect((await pass(jo, 'open', otherKey)).get(7)).toEqual(asked.get(7))
    expect((await plus.list(jo, new Map())).get(1)).toHaveLength(1)
    server.state.on = false
    await expect(pass(mina, 'open')).rejects.toThrow('no_capacity')
    expect(plus.passes.map(({ to, over, purpose }) => [to, over, purpose])).toEqual([['desktop app', 'bench', 'initialize'], ['phone app', 'bench', 'join'], ['phone app', 'bench', 'open']])
  })

  it('signs a bot pass only for its current owner in an active Space', async () => {
    const { plus, server, mina, jo, pass, space } = await group()
    const key = newKey().public
    const hash = createHash('sha256').update(key).digest()
    const need = { purpose: 'bot', spaceId: space.toString('hex'), botPublicKey: key.toString('hex'), botKeyHash: hash.toString('hex') }
    const renew = plus.passFor(jo)
    await expect(plus.passFor(mina)(need)).rejects.toThrow('conflict')
    server.state.begun = true
    const person = (await pass(jo, 'join')).get(7)
    server.state.members.set(person.toString('hex'), 'member')
    server.state.bots.set(need.botKeyHash, person)
    await expect(plus.passFor(mina)(need)).rejects.toThrow('not_found')
    await expect(renew({ ...need, botKeyHash: '0'.repeat(64) })).rejects.toThrow('invalid')
    const supplied = await renew(need)
    expect(supplied).toMatchObject({ purpose: 'bot', botKeyHash: need.botKeyHash })
    const envelope = decodeCbor(bytes(supplied.pass))
    expect(signedBy(plus.issuer.public, envelope.get(1), envelope.get(2))).toBe(true)
    const record = decodeCbor(envelope.get(1))
    expect([7, 8, 9, 19].map((field) => record.get(field))).toEqual([person, hash, 'bot', hash])
    expect(record.has(15) || record.has(18)).toBe(false)
    server.state.members.clear()
    await expect(renew(need)).rejects.toThrow('not_found')
    server.state.members.set(person.toString('hex'), 'member')
    server.state.bots.clear()
    await expect(renew(need)).rejects.toThrow('not_found')
  })

  it('gives passes for the start of the server that is on, and for the one before only as a fault', async () => {
    const { plus, server, mina, pass } = await group()
    server.state.begun = true
    const [first, second] = [server.boot, Buffer.alloc(16, 2)]
    server.boot = second
    expect((await pass(mina, 'open')).get(17)).toEqual(second)
    server.boot = first
    plus.keepBoot()
    server.boot = second
    expect((await pass(mina, 'open')).get(17)).toEqual(first)
  })

  it('is the only Plus the desktop app of a managed run can go to', async () => {
    const home = mkdtempSync(join(tmpdir(), 'groups-bench-test-'))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    const desktop = new Desktop({ home, log: () => {}, managed: { client: 'client', helper: 'helper' } })
    await expect(desktop.start()).rejects.toThrow('not told of the Plus stand-in')
  })
})

describe('the way each app went on the managed server', () => {
  const [DESKTOP, PHONE, JO] = ['04aa', '04bb', '04cc']
  /** A run as it should be: what the stand-in counted, whose devices the server knows and who signed there. */
  const run = () => ({
    plus: {
      endpoints: new Map(['desktop app', 'phone app', "Jo's native client"].map((name) => [name, { name }])),
      requests: [{ from: 'desktop app', path: '/v1/spaces/list' }, { from: 'desktop app', path: '/v1/spaces/list' }],
      passes: [
        { to: 'desktop app', over: 'http', purpose: 'initialize', deviceKey: DESKTOP, boot: '1' },
        { to: 'desktop app', over: 'http', purpose: 'open', deviceKey: DESKTOP, boot: '2' },
        { to: 'phone app', over: 'http', purpose: 'open', deviceKey: PHONE, boot: '1' },
        { to: "Jo's native client", over: 'bench', purpose: 'open', deviceKey: JO, boot: '1' }
      ]
    },
    members: [DESKTOP, JO],
    record: [{ device: DESKTOP }, { device: JO }]
  })

  it('is counted from what arrived', () => {
    const paths = pathsOf(run())
    expect(paths).toMatchObject([
      { device: 'desktop app', requestsToPlus: { '/v1/spaces/list': 2 }, passes: { 'initialize, asked for by the app': 1, 'open, asked for by the app': 1 }, serverStartsWithPass: 2, deviceInGroup: true, messagesSigned: 1 },
      { device: 'phone app', deviceInGroup: false, messagesSigned: 0 },
      { device: "Jo's native client", passes: { 'open, asked for by the bench': 1 }, deviceInGroup: true, messagesSigned: 1 }
    ])
    expect(() => checkPaths(paths)).not.toThrow()
  })

  it.each<[string, (at: ReturnType<typeof run>) => unknown, string]>([
    ['the desktop app had a pass from the bench', (at) => (at.plus.passes[1].over = 'bench'), 'the desktop app did not make the Group'],
    ['the desktop app did not make the Group', (at) => (at.plus.passes[0].purpose = 'open'), 'the desktop app did not make the Group'],
    ['the desktop app got no pass after the restart', (at) => (at.plus.passes[1].boot = '1'), 'no pass for the second start'],
    ['another key signed for the desktop app', (at) => (at.record[0].device = '04dd'), 'no message in the server is signed by the key of the desktop app'],
    ['the phone app asked for nothing', (at) => at.plus.passes.splice(2, 1), 'the phone app asked for no pass'],
    ['the phone app is in the Group', (at) => at.members.push(PHONE), 'the phone app was on the managed server']
  ])('is wrong when %s', (_, change, problem) => {
    const at = run()
    change(at)
    expect(() => checkPaths(pathsOf(at))).toThrow(problem)
  })
})

describe.runIf(onLinux)('a native client that needs a pass', () => {
  /** A made-up client: it asks for a pass until it got `needed` of them. */
  function client(needed: number, passFor?: (need: { purpose: string }) => Promise<object>) {
    const folder = mkdtempSync(join(tmpdir(), 'groups-bench-test-'))
    const binary = join(folder, 'client')
    writeFileSync(binary, `#!${process.execPath}
let held = Buffer.alloc(0), passes = 0
const say = (reply) => { const body = Buffer.from(' ' + JSON.stringify(reply)); const head = Buffer.alloc(4); head.writeUInt32BE(body.length); process.stdout.write(Buffer.concat([head, body])) }
process.stdin.on('data', (data) => {
  held = Buffer.concat([held, data])
  while (held.length >= 4 && held.length >= 4 + held.readUInt32BE()) {
    const end = 4 + held.readUInt32BE()
    const { id, op, input } = JSON.parse(held.subarray(5, end))
    held = held.subarray(end)
    if (op === 'groups.pass.supply') passes += input.pass === 'good'
    if (op !== 'groups.list' || passes >= ${needed}) say({ re: id, result: { op } })
    else { say({ ev: 'pass.needed', purpose: 'open' }); say({ re: id, error: 'pass_required' }) }
  }
})
`)
    chmodSync(binary, 0o700)
    const device = new NativeDevice({ binary, folder, passFor })
    onTestFinished(async () => {
      await device.stop()
      rmSync(folder, { recursive: true, force: true })
    })
    return device
  }

  it('gets it and is asked again', async () => {
    const asked: string[] = []
    const device = client(2, async ({ purpose }) => (asked.push(purpose), { pass: 'good' }))
    expect(await device.request('groups.list', {})).toEqual({ op: 'groups.list' })
    expect(asked).toEqual(['open', 'open'])
  })

  it.each([
    ['nobody gives it one', undefined],
    ['none of them is good', async () => ({ pass: 'bad' })]
  ])('says so when %s', async (_, passFor) => {
    await expect(client(1, passFor).request('groups.list', {})).rejects.toMatchObject({ code: 'pass_required' })
  })
})

describe('a click on the desktop', () => {
  /** A list of rows that a late row above can push down by one row, between a press and its release. */
  function page(late = true) {
    const listeners = new Set<(event: { target: unknown }) => void>()
    let offset = 0
    const rows = ['general', 'design'].map((name, index) => ({
      name,
      clicks: 0,
      textContent: name,
      disabled: false,
      ariaDisabled: null,
      getAttribute: () => null,
      checkVisibility: () => true,
      contains(other: unknown) { return other === this },
      getBoundingClientRect: () => ({ x: 90, y: 289 + offset + index * 32, width: 200, height: 32 })
    }))
    const at = (y: number) => rows.find((row) => { const r = row.getBoundingClientRect(); return y >= r.y && y < r.y + r.height })
    const body = { querySelectorAll: () => rows }
    const document = { querySelectorAll: () => [body], elementFromPoint: (_x: number, y: number) => at(y) ?? null }
    const window: Record<string, unknown> = {
      addEventListener: (_type: string, listener: (event: { target: unknown }) => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: (event: { target: unknown }) => void) => listeners.delete(listener)
    }
    let pressed: ReturnType<typeof at>
    let lateRow = late
    const presses: number[] = []
    const send = async (_method: string, { type, y }: { type: string; y: number }) => {
      if (type === 'mousePressed') {
        presses.push(y)
        pressed = at(y)
        // The row that comes late, at the moment of the first press.
        if (lateRow) { lateRow = false; offset = 32 }
      }
      if (type === 'mouseReleased' && pressed && at(y) === pressed) {
        pressed.clicks++
        for (const listener of [...listeners]) listener({ target: pressed })
      }
    }
    const js = (expression: string) => new Function('window', 'document', 'return ' + expression)(window, document)
    return { rows, presses, send, js }
  }

  it('lands on the control it names when the page moves under the press, and only once', async () => {
    const home = mkdtempSync(join(tmpdir(), 'groups-bench-test-'))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    const desktop = new Desktop({ home, log: () => {}, managed: { client: 'client', helper: 'helper' } })
    const { rows, presses, send, js } = page()
    Object.assign(desktop, { send, js })
    await desktop.click('design', 5_000)
    expect(rows.map(({ name, clicks }) => [name, clicks])).toEqual([['general', 0], ['design', 1]])
    // The first press was at the place the row had before it moved, the second where it is now.
    expect(presses).toEqual([337, 369])
  })

  it('presses once when nothing moves', async () => {
    const home = mkdtempSync(join(tmpdir(), 'groups-bench-test-'))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    const desktop = new Desktop({ home, log: () => {}, managed: { client: 'client', helper: 'helper' } })
    const { rows, presses, send, js } = page(false)
    Object.assign(desktop, { send, js })
    await desktop.click('general', 5_000)
    expect(rows.map(({ name, clicks }) => [name, clicks])).toEqual([['general', 1], ['design', 0]])
    expect(presses).toHaveLength(1)
  })
})

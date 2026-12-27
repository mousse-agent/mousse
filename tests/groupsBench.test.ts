// The Groups bench (docs/groups-bench.md) reports "passed" from three readings: the server's files, the phone's screen
// and one comparison of what was sent with what was seen. A reading that overlooks something is silent, so these check
// that each kind of loss is seen. The apps, the server and a failing run are the bench's own job, not this file's.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readChat, readScreen } from '../scripts/groups-bench/phone.mjs'
import { differences, readRecord } from '../scripts/groups-bench/record.mjs'
import { redact } from '../scripts/groups-bench/run.mjs'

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

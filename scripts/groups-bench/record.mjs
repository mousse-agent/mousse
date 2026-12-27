// What the server holds, read from its database file without the server or any client: the rows of the channel, each
// message decoded from the bytes its author signed and checked against that author's key.
import { createHash, createPublicKey, verify } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** The part of CBOR a signed record uses: whole numbers, bytes, text, lists and maps with number keys. */
export function decodeCbor(bytes) {
  let at = 0
  const take = (length) => {
    if (at + length > bytes.length) throw new Error('a record ends too soon')
    return bytes.subarray(at, (at += length))
  }
  const value = () => {
    const [first] = take(1)
    const kind = first >> 5
    const small = first & 31
    if (small > 27) throw new Error('a record has an unknown length')
    const n = small < 24 ? small : Number(BigInt('0x' + Buffer.from(take(2 ** (small - 24))).toString('hex')))
    if (kind === 0) return n
    if (kind === 2) return Buffer.from(take(n))
    if (kind === 3) return new TextDecoder('utf-8', { fatal: true }).decode(take(n))
    if (kind === 4) return Array.from({ length: n }, value)
    if (kind === 5) return new Map(Array.from({ length: n }, () => [value(), value()]))
    throw new Error('a record has an unknown value')
  }
  const result = value()
  if (at !== bytes.length) throw new Error('a record has more after its end')
  return result
}

const P256 = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex')
/** The message in one signed envelope. Throws unless its author's key signed exactly these bytes. */
export function openMessage(signed) {
  const envelope = decodeCbor(signed)
  const record = envelope.get(1)
  const m = decodeCbor(record)
  if (m.get(1) !== 'mousse-spaces-message-v1') throw new Error('a stored row is not a message')
  const key = createPublicKey({ key: Buffer.concat([P256, m.get(7)]), format: 'der', type: 'spki' })
  if (!verify('sha256', record, { key, dsaEncoding: 'ieee-p1363' }, envelope.get(2))) throw new Error('a stored message is not signed by its author')
  const hex = (n) => m.get(n).toString('hex')
  return { group: hex(3), channel: hex(4), id: hex(5), member: hex(6), device: hex(7), text: m.get(10), digest: createHash('sha256').update(record).digest('hex') }
}

const open = (data, group) => new DatabaseSync(join(data, 'spaces', group, 'space.sqlite'), { readOnly: true })

/** The public keys of the Group's devices. */
export function readDevices(data, group) {
  const db = open(data, group)
  try {
    return db.prepare('SELECT hex(pub) AS pub FROM devices WHERE NOT revoked').all().map((row) => row.pub.toLowerCase())
  } finally {
    db.close()
  }
}

/** The channel's messages in the server's order: `{ seq, text, sender, device }`, the device by its public key. */
export function readRecord(data, group, channel) {
  const db = open(data, group)
  try {
    const names = new Map(db.prepare('SELECT hex(id) AS id, display FROM members').all().map((row) => [row.id.toLowerCase(), row.display]))
    const owners = new Map(db.prepare('SELECT hex(pub) AS pub, hex(member_id) AS member FROM devices WHERE NOT revoked').all().map((row) => [row.pub.toLowerCase(), row.member.toLowerCase()]))
    const rows = db.prepare('SELECT seq, hex(id) AS id, hex(member) AS member, hex(author) AS author, hex(digest) AS digest, signed FROM messages WHERE hex(channel) = ? ORDER BY seq').all(channel.toUpperCase())
    return rows.map((row) => {
      const message = openMessage(Buffer.from(row.signed))
      const same = { id: message.id, member: message.member, author: message.device, digest: message.digest }
      for (const [column, value] of Object.entries(same)) if (row[column].toLowerCase() !== value) throw new Error(`message ${row.seq} is stored under another ${column} than its author signed`)
      if (message.group !== group || message.channel !== channel) throw new Error(`message ${row.seq} was signed for another channel`)
      if (owners.get(message.device) !== message.member) throw new Error(`message ${row.seq} was signed by a device its sender does not have`)
      return { seq: row.seq, text: message.text, sender: names.get(message.member), device: message.device }
    })
  } finally {
    db.close()
  }
}

/**
 * What is wrong with `seen` when it should be exactly `expected`, in that order: every message once, under its sender
 * (and from its device, where the place tells it), and nothing else. Empty when all is well.
 */
export function differences(expected, seen) {
  const problems = []
  const quote = (text) => JSON.stringify(text)
  for (const { text, sender, device } of expected) {
    const found = seen.filter((message) => message.text === text)
    if (found.length === 0) problems.push(`missing: ${quote(text)} from ${sender}`)
    if (found.length > 1) problems.push(`${found.length} times: ${quote(text)}`)
    for (const message of found) {
      if (message.sender !== sender) problems.push(`${quote(text)} is under ${message.sender}, not ${sender}`)
      if (message.device && message.device !== device) problems.push(`${quote(text)} came from another device than the one that sent it`)
    }
  }
  const wanted = expected.map((message) => message.text)
  for (const { text } of seen) if (!wanted.includes(text)) problems.push(`not sent in this run: ${quote(text)}`)
  const order = (texts) => [...new Set(texts)]
  const shown = order(seen.map((message) => message.text).filter((text) => wanted.includes(text)))
  const should = wanted.filter((text) => shown.includes(text))
  if (shown.join('\n') !== should.join('\n')) problems.push(`out of order: ${shown.map(quote).join(', ')}`)
  return problems
}

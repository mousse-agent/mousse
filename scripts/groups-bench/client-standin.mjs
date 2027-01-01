// A stand-in for the Groups client program (`mousse-spaces-client`) that needs no server: it answers from a made-up world
// (`world.mjs`). It speaks the client's frames over a pipe, so the real app starts it like the real one (`writeStandIn`).
// It proves the app's side only.
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'
import { idOf, newId, refuse, without, World } from './world.mjs'

const PIECE = 200 * 1024
/** All a watch may be asked with. The real client refuses a request with anything else in it. */
const WATCH = new Set(['groupId', 'channelIds', 'places', 'revision', 'limits', 'uncapped'])
const CAPABILITIES = [
  'groups.list', 'groups.info', 'groups.channels.info', 'groups.open', 'groups.send', 'groups.history', 'groups.messages.get',
  'groups.messages.read', 'groups.messages.edit', 'groups.messages.remove', 'groups.messages.answer', 'groups.react',
  'groups.send.recoverable', 'groups.watch', 'groups.unwatch', 'groups.reply.parts', 'groups.audience', 'groups.features',
  'groups.channels.mute', 'groups.files.begin', 'groups.files.part', 'groups.files.read',
  'groups.picture.set', 'groups.picture.read'
]

/** The frames of the client's pipe: a length, the type of a JSON frame, and the JSON. */
const frame = (value) => {
  const body = Buffer.from(JSON.stringify(value))
  const head = Buffer.alloc(5)
  head.writeUInt32BE(body.length + 1)
  head[4] = 1
  return Buffer.concat([head, body])
}

/**
 * Answers the app over the client's pipe as `me`. `refuses(op, input)`: a code to refuse this request with, or a promise
 * it waits for first. `heard(op, input)` sees each request.
 */
export function serve(world, me, input, output, { capabilities = CAPABILITIES, refuses = () => undefined, heard = () => {}, changed = () => {} } = {}) {
  let buffered = Buffer.alloc(0)
  let tag = 0
  const watches = new Map()
  const say = (value) => output.write(frame(value))
  const answer = (re, result) => {
    const text = JSON.stringify(result)
    if (text.length < PIECE) return say({ re, result })
    for (let n = 0; n * PIECE < text.length; n++) say({ re, n, part: text.slice(n * PIECE, (n + 1) * PIECE), more: (n + 1) * PIECE < text.length })
  }
  async function take({ id, op, input = {} }) {
    heard(op, input)
    try {
      const refused = await refuses(op, input)
      if (refused) throw refuse(refused)
      if (op === 'hello') return answer(id, { version: 2, capabilities, ...(input.abilities ? { abilities: [] } : {}) })
      if (op === 'groups.watch') {
        if (Object.keys(input).some((field) => !WATCH.has(field))) throw refuse('invalid_request')
        watches.get(input.groupId)?.stop()
        const watchId = String(++tag)
        const watch = world.watch(me, input, (event) => say({ ev: 'groups.changed', watchId, ...event }))
        watches.set(input.groupId, { ...watch, watchId })
        answer(id, { ...watch.ack, watchId })
        for (const event of watch.missed) say({ ev: 'groups.changed', watchId, ...event })
        return
      }
      if (op === 'groups.unwatch') {
        const watch = watches.get(input.groupId)
        watch?.stop()
        watches.delete(input.groupId)
        answer(id, { groupId: input.groupId, unwatched: !!watch })
        if (watch) say({ ev: 'groups.changed', watchId: watch.watchId, groupId: input.groupId, reason: 'ended', error: 'unwatched' })
        return
      }
      if (op.startsWith('groups.files.')) return answer(id, files(world, op, input))
      answer(id, world.ask(me, op, input))
      changed()
    } catch (error) {
      if (!error.code) console.error(error)
      say({ re: id, error: error.code ?? 'invalid_request' })
    }
  }
  input.on('data', (bytes) => {
    buffered = Buffer.concat([buffered, bytes])
    while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
      const end = 4 + buffered.readUInt32BE(0)
      const request = JSON.parse(buffered.subarray(5, end).toString())
      buffered = buffered.subarray(end)
      void take(request)
    }
  })
  return { stop: () => [...watches.values()].forEach((watch) => watch.stop()) }
}

/** Pictures in messages: what was uploaded, or put there by `World.by`, is given back. */
function files(world, op, input) {
  const { bytes } = world.state
  if (op === 'groups.files.begin') {
    const uploadId = newId()
    bytes[uploadId] = { ...without(input, 'groupId', 'channelId'), data: '' }
    return { uploadId, offset: '0' }
  }
  if (op === 'groups.files.part') {
    const upload = bytes[input.uploadId]
    upload.data = Buffer.concat([Buffer.from(upload.data, 'base64'), Buffer.from(input.data, 'base64')]).toString('base64')
    const offset = Buffer.byteLength(upload.data, 'base64')
    return { uploadId: input.uploadId, offset: String(offset), complete: offset === Number(upload.size) }
  }
  const file = bytes[`${input.messageId}/${input.index}`]
  if (!file) throw refuse('gone')
  const data = Buffer.from(file.data, 'base64')
  const piece = data.subarray(Number(input.offset), Number(input.offset) + 128 * 1024)
  return { offset: input.offset, size: file.size, sha256: file.sha256, data: piece.toString('base64'), more: Number(input.offset) + piece.length < data.length }
}

const WORLD = 'standin-world.json'
const DOOR = 'standin.sock'
/** The program itself: it keeps its world in its folder, and takes what others do there from `tellStandIn`. */
export function run() {
  const world = new World(existsSync(WORLD) ? JSON.parse(readFileSync(WORLD, 'utf8')) : undefined)
  const { me } = world.state
  const save = () => {
    writeFileSync(WORLD + '.new', JSON.stringify(world.state))
    renameSync(WORLD + '.new', WORLD)
  }
  // What this answers with next instead: `{ op, code }` refuses it once, `{ op, wait: true }` holds it until `{ op }`.
  const orders = new Map()
  serve(world, me, process.stdin, process.stdout, {
    changed: save,
    refuses: (op) => {
      const order = orders.get(op)
      if (order?.code && !order.always) orders.delete(op)
      return order?.code ?? order?.promise
    }
  })
  rmSync(DOOR, { force: true })
  createServer((socket) => {
    let text = ''
    socket.on('data', (bytes) => {
      text += bytes
      if (!text.endsWith('\n')) return
      let reply
      try {
        const { who, where, op, input } = JSON.parse(text)
        if (op === 'order') {
          orders.get(input.op)?.release?.()
          orders.delete(input.op)
          if (input.wait) {
            const { promise, resolve } = Promise.withResolvers()
            orders.set(input.op, { promise, release: resolve })
          } else if (input.code) orders.set(input.op, input)
        } else if (op === 'exit') process.exit(1)
        else reply = world.by(who, where, op, input)
        save()
      } catch (error) {
        reply = { error: error.code ?? String(error.stack) }
      }
      socket.end(JSON.stringify(reply ?? null))
    })
  }).listen(DOOR)
  process.stdin.on('end', () => process.exit(0))
}

/** Writes the program into `path`, where the app looks for its Groups client. It is started without an environment, so it names Node itself. */
export function writeStandIn(path) {
  writeFileSync(path, `#!${process.execPath}\nimport(${JSON.stringify(import.meta.filename)}).then((standin) => standin.run())\n`)
  chmodSync(path, 0o755)
}
/** Puts a world in the folder of a profile's Groups, for `me` by name. */
export function placeWorld(folder, world, me) {
  world.state.me = idOf(me)
  writeFileSync(join(folder, WORLD), JSON.stringify(world.state))
}
/** Something another person or a bot does, in the world of a stand-in that runs in `folder`. */
export function tellStandIn(folder, who, where, op, input) {
  return new Promise((resolve, reject) => {
    let text = ''
    const socket = connect(join(folder, DOOR), () => socket.write(JSON.stringify({ who, where, op, input }) + '\n'))
    socket.on('data', (bytes) => (text += bytes))
    socket.on('error', reject)
    socket.on('end', () => {
      // Told to end, it says nothing.
      const reply = text ? JSON.parse(text) : null
      if (reply?.error) reject(new Error(reply.error))
      else resolve(reply)
    })
  })
}

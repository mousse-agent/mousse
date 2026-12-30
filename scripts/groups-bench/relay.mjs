// The way between one device and the server, as a relay of the run's own: it passes everything on, notes every message
// that is sent, and loses what it is told to lose. Either the request, so that the server never hears of the message,
// or the answer, so that the server has it and the device does not know.
//
// To see which is which it ends the connection on each side, with the certificate and key that the run made for its own
// server. The device checks that certificate as always, and the server's signatures and its own go through unchanged.
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import WebSocket, { WebSocketServer } from 'ws'
import { decodeCbor } from './cbor.mjs'
import { Failed } from './lib.mjs'
import { openMessage } from './record.mjs'

/** One frame between a client and the server (mousse-spaces, spaces-core/src/wire.rs). */
const frame = (data) => {
  const fields = decodeCbor(data)
  return { kind: fields.get(2), id: fields.get(3).toString('hex'), body: fields.get(5) }
}

export class Relay {
  /** `device`: whose way it is, for the report. */
  constructor({ device, server }) {
    this.device = device
    this.server = server
    /**
     * Every time the device sent a message, in order: the message as its author signed it, `lost` (`request`, `answer`
     * or null), and `seq`, the number the server gave it in an answer, also in one that was lost. `answerFor` is only
     * there when that answer was about another message.
     */
    this.sends = []
    /** Every request about a file's bytes, in order: its `kind`, the `offset` it is for, and what the server had `stored` when it answered. */
    this.files = []
    this.open = new Set()
  }

  async start() {
    const key = (name) => readFileSync(this.server.file(name))
    this.ca = key('ca.pem')
    this.http = createServer({ cert: key('leaf.pem'), key: key('leaf.key'), minVersion: 'TLSv1.3' })
    // A device that goes away in the middle of something is what this is for.
    this.http.on('tlsClientError', () => {}).on('clientError', (_, socket) => socket.destroy())
    this.takes = new WebSocketServer({ noServer: true, perMessageDeflate: false })
    this.http.on('upgrade', (request, socket, head) => this.take(request, socket, head))
    this.http.listen(0, '127.0.0.1')
    await once(this.http, 'listening')
    this.port = this.http.address().port
  }

  /** From now on it loses this part of every message to that Group. Everything else goes on. */
  lose(part, group) {
    this.losing = { part, group }
  }
  mend() {
    this.losing = undefined
  }

  /**
   * Answers and events wait from now on, until `letThrough`: a slow network. With `files`, only what answers a request
   * about a file's bytes waits, so the device can still connect and ask.
   */
  hold({ files = false } = {}) {
    this.waiting = []
    this.onlyFiles = files
  }
  letThrough() {
    const all = this.waiting ?? []
    this.waiting = undefined
    for (const pass of all) pass()
  }

  /** The device loses its connections and gets no new one, until `reach`. The server and everybody else go on. */
  leave() {
    this.away = true
    this.waiting = undefined
    for (const down of this.takes?.clients ?? []) down.terminate()
  }
  reach() {
    this.away = false
  }

  /** A device's connection is taken once the server has taken the relay's. While the server is away there is none. */
  take(request, socket, head) {
    socket.on('error', () => {})
    if (this.away) return void socket.destroy()
    const up = new WebSocket(`wss://${this.server.host}:${this.server.port}${request.url}`, request.headers['sec-websocket-protocol']?.split(/, */) ?? [], { ca: this.ca, perMessageDeflate: false })
    this.open.add(up)
    up.once('close', () => this.open.delete(up))
    up.on('error', () => socket.destroy())
    socket.once('close', () => up.terminate())
    up.once('open', () => (this.away ? socket.destroy() : this.takes.handleUpgrade(request, socket, head, (down) => this.join(down, up))))
  }

  join(down, up) {
    const cut = () => {
      down.terminate()
      up.terminate()
    }
    const asked = new Map()
    const moving = new Map()
    down.on('error', cut).on('close', () => up.terminate())
    up.on('close', (code, reason) => (code >= 1000 && ![1005, 1006, 1015].includes(code) ? down.close(code, reason) : down.terminate()))
    const guarded = (act) => (data) => {
      try {
        act(data)
      } catch (error) {
        // Something the bench does not know went by: no reading of this run would be sure.
        this.trouble ??= error
        cut()
      }
    }
    down.on('message', guarded((data) => {
      const { kind, id, body } = frame(data)
      if (kind === 'send') {
        const send = { ...openMessage(decodeCbor(body).get(1)), lost: null, seq: null }
        this.sends.push(send)
        if (this.losing?.part === 'request' && this.losing.group === send.group) {
          send.lost = 'request'
          return cut()
        }
        asked.set(id, send)
      }
      if (/^file\.(begin|part|read)$/.test(kind)) {
        const file = { kind, offset: kind === 'file.begin' ? undefined : decodeCbor(body).get(kind === 'file.read' ? 4 : 2) }
        this.files.push(file)
        moving.set(id, file)
      }
      up.send(data)
    }))
    up.on('message', guarded((data) => {
      const { kind, id, body } = frame(data)
      const send = asked.get(id)
      asked.delete(id)
      const file = moving.get(id)
      moving.delete(id)
      if (file && file.kind !== 'file.read' && kind === 'ok') file.stored = decodeCbor(body).get(2)
      if (send && kind === 'ok') {
        const answer = decodeCbor(body)
        send.seq = answer.get(2)
        const about = answer.get(1).toString('hex')
        if (about !== send.id) send.answerFor = about
        if (this.losing?.part === 'answer' && this.losing.group === send.group) {
          send.lost = 'answer'
          return cut()
        }
      }
      if (this.waiting && (file || !this.onlyFiles)) this.waiting.push(() => down.send(data))
      else down.send(data)
    }))
  }

  /** Every time a message with these words was sent. */
  of(text) {
    return this.sends.filter((send) => send.text === text)
  }

  async stop() {
    if (!this.http) return
    for (const up of this.open) up.terminate()
    const closed = new Promise((done) => this.http.close(done))
    this.http.closeAllConnections()
    for (const down of this.takes.clients) down.terminate()
    await closed
    if (this.trouble) throw new Failed(`the relay of ${this.device} met something it does not know: ${this.trouble.message}`)
  }
}

// The same server as a managed node: it holds Groups for Plus, takes nobody without a pass that Plus signed, and is told
// by its parent (plus.mjs) which Groups it has. Its address is a name, as a hosted server's is.
import { createHash, randomBytes } from 'node:crypto'
import { connect } from 'node:net'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { decodeCbor, encodeCbor } from './cbor.mjs'
import { Failed, until, within } from './lib.mjs'
import { LIMITS } from './plus.mjs'
import { Server } from './server.mjs'

/** A file that says how much it holds, so that the server never takes a part of it for the whole. */
export function sealed(format, entries) {
  const text = [`${format} v1 ${entries.length}`, ...entries, ''].join('\n')
  return `${text}end ${createHash('sha256').update(text).digest('hex')}\n`
}

export class ManagedServer extends Server {
  /** `issuer`: the public key whose passes it takes. */
  async prepare(issuer) {
    await super.prepare('DNS:localhost')
    this.nodeId = createHash('sha256').update(Buffer.from(this.key, 'hex')).digest()
    this.roster = new Map()
    this.write('issuers', sealed('mousse-spaces-issuer-keys', [issuer.toString('hex')]))
    this.write('assignments', sealed('mousse-spaces-assignments', []))
  }

  /** Replaces a file at once, as the server may read it at any time. */
  write(name, text) {
    writeFileSync(this.file(name + '.new'), text, { mode: 0o600 })
    renameSync(this.file(name + '.new'), this.file(name))
  }

  command() {
    // Every start is another boot. A pass is for one boot only.
    this.boot = randomBytes(16)
    this.admin = this.file('admin.sock')
    // One that an earlier start left says nothing of this one.
    rmSync(this.admin, { force: true })
    return ['serve-public', '--managed', this.data, this.address, 'localhost', ...this.files(), this.file('issuers'), this.file('assignments'), this.nodeId.toString('hex'), this.boot.toString('hex'), this.admin]
  }

  async start() {
    // A device of a person who is in the Group needs nobody's approval, as on the hosted servers.
    this.env = { MOUSSE_SPACES_AUTO_BIND_DEVICES: '1' }
    await super.start()
    await until('the managed server takes its parent', 10_000, () => existsSync(this.admin) || undefined)
  }

  /** One request over the server's own socket for its parent. */
  async ask(...fields) {
    const body = encodeCbor(new Map(fields.map((value, at) => [at + 1, value])))
    const head = Buffer.alloc(4)
    head.writeUInt32BE(body.length)
    const socket = connect(this.admin)
    try {
      const reply = await within(
        new Promise((done, fail) => {
          let held = Buffer.alloc(0)
          socket.once('error', fail).once('close', () => fail(new Error('the managed server closed the connection of its parent')))
          socket.on('data', (data) => {
            held = Buffer.concat([held, data])
            if (held.length >= 4 && held.length >= 4 + held.readUInt32BE()) done(decodeCbor(held.subarray(4, 4 + held.readUInt32BE())))
          })
          socket.write(Buffer.concat([head, body]))
        }),
        10_000
      )
      if (!reply) throw new Error('the managed server did not answer its parent')
      if (reply.get(1) === 'error') throw new Failed(`the managed server refused its parent's ${fields[0]}: ${reply.get(6)}`)
      return reply
    } finally {
      socket.destroy()
    }
  }

  /** The Groups it has from now on. */
  async assign(spaces) {
    // Longer than any run: the lease is not renewed.
    const until = Date.now() + 30 * 60_000
    this.write('assignments', sealed('mousse-spaces-assignments', spaces.map((space) => `${space.toString('hex')} 1 ${until} 1 ${LIMITS.members} ${LIMITS.bytes} ${LIMITS.historyDays} full`)))
    await this.ask('reload')
  }
  /** Prepares the empty file of one of them. */
  stage(space, receipt) {
    return this.ask('stage', space, 1, receipt)
  }
  async initialized(space) {
    return (await this.ask('settle', space, 1, 'inspect')).get(1) === 'initialized'
  }
  /** Who is in a Group and as what, by the references their passes have. While it is stopped, as last heard. */
  async members(space) {
    const id = space.toString('hex')
    if (this.running() && (await this.initialized(space))) {
      const reply = await this.ask('settle', space, 1, 'roster')
      this.roster.set(id, new Map(reply.get(5).map((row) => [row.get(1).toString('hex'), row.get(2)])))
    }
    return this.roster.get(id) ?? new Map()
  }

  /**
   * What a native client needs for hosted Groups: whose passes to take and, in a debug build, which root certificate to
   * trust. Without `root` it refuses an address on this computer, as the phone app does.
   */
  provision(folder, { profileId, issuer, root = true }) {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    if (root) writeFileSync(join(folder, 'hosted.der'), this.ca, { mode: 0o600 })
    writeFileSync(join(folder, 'profile.json'), JSON.stringify({ version: 1, profileId, plusIssuers: [issuer.toString('hex')], ...(root && { hostedRoots: 'hosted.der' }) }), { mode: 0o600 })
  }
}

// One private Spaces server on loopback with made-up people: its certificates, keys and Group, and its starts and stops.
import { X509Certificate, createHash } from 'node:crypto'
import { connect } from 'node:net'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Failed, freePort, own, plainEnv, run, until } from './lib.mjs'
import { readDevices } from './record.mjs'

const EC = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes']

export class Server {
  /** `limits`: a program and its arguments that starts the server with less of the computer than all of it. */
  constructor({ binary, folder, log, limits = [] }) {
    this.binary = binary
    this.limits = limits
    this.folder = folder
    this.data = join(folder, 'data')
    this.log = log
    mkdirSync(this.data, { recursive: true, mode: 0o700 })
  }

  file(name) {
    return join(this.folder, name)
  }

  /** The server's own command line. */
  async cli(...args) {
    return (await run(this.binary, args, { cwd: this.folder, env: plainEnv() })).trim()
  }

  /** Makes a device key and gives its public half. */
  keygen(file) {
    return this.cli('keygen', file)
  }

  /** `host`: how the clients call it, as its certificate says. */
  async prepare(host = 'IP:127.0.0.1') {
    this.host = host.split(':')[1]
    const openssl = (...args) => run('/usr/bin/openssl', args, { cwd: this.folder, env: plainEnv() })
    writeFileSync(this.file('leaf.ext'), `subjectAltName=${host}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`)
    await openssl('req', '-x509', ...EC, '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=groups-bench', '-addext', 'basicConstraints=critical,CA:TRUE')
    await openssl('req', ...EC, '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=groups-bench server')
    await openssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-extfile', 'leaf.ext', '-days', '2', '-out', 'leaf.pem')
    await openssl('pkcs8', '-topk8', '-nocrypt', '-in', 'leaf.key', '-outform', 'der', '-out', 'leaf.p8')
    const leaf = new X509Certificate(readFileSync(this.file('leaf.pem')))
    writeFileSync(this.file('leaf.der'), leaf.raw)
    this.ca = new X509Certificate(readFileSync(this.file('ca.pem'))).raw
    this.spki = createHash('sha256').update(leaf.publicKey.export({ type: 'spki', format: 'der' })).digest('hex')
    this.key = await this.keygen('server.key')
    this.address = `127.0.0.1:${(this.port = await freePort())}`
  }

  /** With the server stopped: a Group whose owner holds `ownerKey`, and one more member. Gives their IDs. */
  async makeGroup({ name, owner, ownerKey, member, memberPublicKey }) {
    const op = () => this.cli('op')
    const [group, , general] = (await this.cli(this.data, ownerKey, 'create', await op(), name, owner)).split(' ')
    const [memberId] = (await this.cli(this.data, ownerKey, group, 'apply', await op(), '1', 'member', member, memberPublicKey)).split(' ')
    const ownerId = /owner ([0-9a-f]{32})/.exec(await this.cli(this.data, ownerKey, group, 'show'))?.[1]
    if (![group, general, memberId, ownerId].every((id) => /^[0-9a-f]{32}$/.test(id))) throw new Failed('the server command line gave no Group')
    return { group, general, ownerId, memberId }
  }

  /** What a native client needs to reach this server, in the client's own `profile.json`. `port`: that of a relay before it. */
  provision(folder, { profileId, groups, keys = {}, port = this.port }) {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    writeFileSync(join(folder, 'ca.der'), this.ca, { mode: 0o600 })
    for (const group of Object.keys(keys)) copyFileSync(this.file(keys[group]), join(folder, group + '.key'))
    writeFileSync(join(folder, 'profile.json'), JSON.stringify({ version: 1, profileId, address: `127.0.0.1:${port}`, serverKey: this.key, spki: this.spki, groups }), { mode: 0o600 })
  }

  /**
   * How it is started: with its files, for the one person who may make Groups. With `pairCreator` that person is not
   * known yet: the server writes a one-use setup link and code to `creator.code`, and keeps the key of whoever claims
   * creator rights with them in `creator` (`mousse-spaces serve ... @CREATOR_FILE`).
   */
  async command() {
    if (this.pairCreator) return ['serve', this.data, this.address, ...this.files(), '@' + this.file('creator')]
    this.creator ??= await this.keygen('creator.key')
    return ['serve', this.data, this.address, ...this.files(), this.creator]
  }

  /** The setup link and code a started server with `pairCreator` wrote for its creator, until one claims them. */
  creatorCode(ms = 20_000) {
    return until('the server writes the setup link and code for its creator', ms, () => {
      const [link, code] = existsSync(this.file('creator.code')) ? readFileSync(this.file('creator.code'), 'utf8').trim().split(/\s+/) : []
      return link && code ? { link, code } : undefined
    })
  }
  files() {
    return ['leaf.der', 'leaf.p8', 'server.key'].map((name) => this.file(name))
  }

  running() {
    return !!this.process?.running()
  }

  async start() {
    const [program, ...args] = [...this.limits, this.binary, ...(await this.command())]
    this.process = own(program, args, { cwd: this.folder, env: { ...plainEnv(), ...this.env }, log: this.log })
    await until('the server listens', 20_000, () => {
      if (!this.running()) throw new Failed('the server ended while starting')
      return new Promise((done) => {
        const socket = connect(this.port, '127.0.0.1', () => (socket.destroy(), done(true)))
        socket.once('error', () => done(undefined))
      })
    })
  }

  async stop() {
    await this.process?.stop()
  }

  /** The public keys of every device in the Group, from the server's own files. */
  devicesOf({ group }) {
    return readDevices(this.data, group)
  }

  /** A copy of everything the stopped server holds, and putting it back: the fault of a server that lost messages. */
  keepCopy() {
    cpSync(this.data, this.file('data.before'), { recursive: true })
  }
  putCopyBack() {
    renameSync(this.data, this.file('data.lost'))
    renameSync(this.file('data.before'), this.data)
  }
}

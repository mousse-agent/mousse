// A stand-in for Mousse Plus, the parent of a managed Spaces server. It is a fixture of the bench: it speaks just enough
// of Plus's API for the two real apps to sign in, find a hosted Group and get passes for it, and it does for the server
// what Plus does (it prepares Groups there and says who may use them). It listens on this computer alone and knows
// nobody but the bench's made-up people. Everything it signs, the server and the clients check as they check Plus's.
//
// What each record holds is said in mousse-spaces (spec/pass.md, README "Local admin socket") and mousse-plus
// (docs/spaces-api.md); the sign-in follows mousse-net's own test stand-in (mousse-helper/tests/common/plus_standin.rs).
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { decodeCbor, encodeCbor, signedBy, signRecord } from './cbor.mjs'
import { Failed, until } from './lib.mjs'

/** How long a pass lasts. Plus gives at most five minutes. A run that passes is mostly over before one has run out. */
const PASS_MS = 120_000
/** The Free plan's limits. */
export const LIMITS = { groups: 3, members: 3, bytes: 100_000_000, historyDays: 0 }

const sha256 = (bytes) => createHash('sha256').update(bytes).digest()
const now = () => Math.floor(Date.now() / 1000)
const map = (fields) => new Map(Object.entries(fields).filter(([, value]) => value !== undefined).map(([key, value]) => [Number(key), value]))

/** An answer of Plus that says no: `{1: code}`. */
class Refused extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
  }
}

/** The pass that lets one device use one Space on this start of the server, `{1: record, 2: signature}`. */
export function signPass({ issuer, limits = LIMITS, ...pass }) {
  const hash = sha256(pass.deviceKey)
  return signRecord(
    map({
      1: 'mousse-spaces-pass-v1', 2: issuer.id, 3: pass.passId, 4: pass.space, 5: pass.nodeId, 6: pass.epoch, 7: pass.personRef,
      8: hash, 9: pass.purpose, 10: pass.issuedAt, 11: pass.expires, 12: 'full',
      13: map({ 1: limits.members, 2: limits.bytes, 3: limits.historyDays }), 14: 1, 15: pass.creation, 16: pass.endpointRef, 17: pass.boot, 18: pass.invite,
      19: pass.purpose === 'bot' ? hash : undefined
    }),
    issuer.key
  )
}

/** A key that signs passes, with its public half and the ID by which they name it. */
export function makeIssuer() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const publicBytes = publicKey.export({ type: 'spki', format: 'der' }).subarray(-65)
  return { key: privateKey, public: publicBytes, id: sha256(publicBytes).subarray(0, 8) }
}

export class Plus {
  /** `people`: the names of the accounts it has. */
  constructor({ people }) {
    this.issuer = makeIssuer()
    this.accounts = new Map(people.map((name) => [name, { name, id: randomBytes(16), personRefs: new Map(), revision: 1 }]))
    /** The pictures of its accounts, by the SHA-256 of their bytes. */
    this.pictures = new Map()
    this.links = new Map()
    this.endpoints = new Map()
    this.tokens = new Map()
    /** The Groups its server has prepared, and by the same key the preparing of each, also one that failed. */
    this.spaces = new Map()
    this.reservations = new Map()
    this.assigned = []
    /** Every request over HTTP and every pass it gave, with the device that asked: what the report counts. */
    this.requests = []
    this.passes = []
    /** The port at which a device finds the server, by the device's name, when a relay is in between. */
    this.ports = new Map()
  }

  /** `server`: the managed server it is the parent of. */
  async start(server) {
    this.server = server
    this.http = createServer((request, response) => {
      const body = []
      request.on('data', (part) => body.push(part)).on('end', async () => {
        let status = 200
        let answer
        const picture = this.pictures.get(/^\/v1\/avatars\/([0-9a-f]{64})\.webp$/.exec(request.url)?.[1])
        // Anybody may load one, as a browser does.
        if (request.method === 'GET' && picture) return response.writeHead(200, { 'content-type': 'image/webp', 'content-length': picture.length, connection: 'close' }).end(picture)
        try {
          answer = await this.answer(request, Buffer.concat(body))
        } catch (error) {
          status = error instanceof Refused ? error.status : 500
          answer = map({ 1: error instanceof Refused ? error.message : 'internal' })
          if (status === 500) this.trouble ??= error
        }
        const bytes = encodeCbor(answer)
        response.writeHead(status, { 'content-type': 'application/cbor', 'cache-control': 'no-store', 'content-length': bytes.length, connection: 'close' }).end(bytes)
      })
    })
    await new Promise((done, fail) => this.http.once('error', fail).listen(0, '127.0.0.1', done))
    this.port = this.http.address().port
    this.url = `http://127.0.0.1:${this.port}`
  }

  async stop() {
    if (!this.http) return
    const closed = new Promise((done) => this.http.close(done))
    this.http.closeAllConnections()
    await closed
    if (this.trouble) throw new Failed(`the Plus stand-in broke: ${this.trouble.message}`)
  }

  async answer({ method, url, headers }, body) {
    if (!/^1\.[0-2]$/.test(headers['mousse-plus-api'] ?? '')) throw new Refused(400, 'version')
    if (body.length > 16_384) throw new Refused(413, 'too_large')
    const read = () => {
      try {
        return decodeCbor(body)
      } catch {
        throw new Refused(400, 'invalid')
      }
    }
    if (method === 'POST' && url === '/v1/link/start') return this.linkStart(read())
    if (method === 'POST' && url === '/v1/link/poll') return this.linkPoll(read())
    if (method === 'POST' && url === '/v1/token') return this.token(read())
    const endpoint = this.tokens.get(/^Bearer (.+)$/.exec(headers.authorization ?? '')?.[1])
    if (!endpoint) throw new Refused(401, 'unauthorized')
    this.requests.push({ from: endpoint.name, path: url })
    if (method === 'GET' && url === '/v1/account') return map({ 1: 1, 2: 'free', 3: now() + 86_400, 4: endpoint.id, 5: this.endpoints.size, 6: endpoint.account.id })
    if (method === 'GET' && url === '/v1/account/profile') {
      const { name, picture, revision } = endpoint.account
      return map({ 1: name.toLowerCase(), 2: picture ?? this.notChosen, 3: revision })
    }
    if (method === 'GET' && url === '/v1/avatars/defaults') return map({ 1: this.notChosen ? [map({ 1: 'lilac', 2: this.notChosen })] : [] })
    if (method === 'GET' && url === '/v1/usage') {
      const pool = map({ 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 })
      return map({ 1: now(), 2: now() + 86_400, 3: pool, 4: pool })
    }
    if (method === 'POST' && url === '/v1/spaces/issuers') return map({ 1: 1, 2: [map({ 1: this.issuer.id, 2: this.issuer.public })] })
    if (method === 'POST' && url === '/v1/spaces/list') return this.list(endpoint, read())
    if (method === 'POST' && url === '/v1/spaces/reserve') return this.reserve(endpoint, read())
    if (method === 'POST' && url === '/v1/spaces/status') return this.status(endpoint, read())
    if (method === 'POST' && url === '/v1/spaces/resolve') return this.resolve(endpoint, read(), 'http')
    // Relays, the device directory, mail and the account's change events: as a Plus answers that does not have them.
    throw new Refused(404, 'not_found')
  }

  // The sign-in: an app shows a code, its person approves that code on the website, and the app proves its own key.

  linkStart(request) {
    const id = randomBytes(16)
    const code = Array.from(randomBytes(8), (byte) => 'BCDFGHJKLMNPQRSTVWXZ'[byte % 20]).join('')
    this.links.set(id.toString('hex'), { key: request.get(1), code })
    return map({ 1: id, 2: code, 3: this.url + '/link', 4: now() + 600, 5: 500 })
  }

  /** A record its sender signed with `keyOf(record)`, for the purpose `domain`. */
  proven(envelope, domain, keyOf) {
    const record = decodeCbor(envelope.get(1))
    const key = record.get(1) === domain && keyOf(record)
    if (!key || !signedBy(key, envelope.get(1), envelope.get(2))) throw new Refused(401, 'unauthorized')
    return record
  }

  linkPoll(envelope) {
    const link = (record) => this.links.get(record.get(2).toString('hex'))
    const { endpoint } = link(this.proven(envelope, 'mousse-plus-link-v1', (record) => link(record)?.key))
    return endpoint ? map({ 1: 1, 2: endpoint.id, 3: `${endpoint.account.name.toLowerCase()}@example.invalid` }) : map({ 1: 0 })
  }

  token(envelope) {
    const endpoint = (record) => this.endpoints.get(record.get(2).toString('hex'))
    const record = this.proven(envelope, 'mousse-plus-token-v1', (record) => endpoint(record)?.key)
    if (record.get(3) !== this.url) throw new Refused(400, 'wrong_audience')
    const token = randomBytes(32).toString('base64url')
    this.tokens.set(token, endpoint(record))
    return map({ 1: token, 2: now() + 3600 })
  }

  /** The address of a picture that is there from now on. */
  keepPicture(bytes) {
    const name = sha256(bytes).toString('hex')
    this.pictures.set(name, bytes)
    return `${this.url}/v1/avatars/${name}.webp`
  }
  /** What a person does on the website: chooses their picture. */
  choosePicture(person, bytes) {
    const account = this.accounts.get(person)
    account.picture = this.keepPicture(bytes)
    account.revision++
  }

  /** What a person does on the website: lets the device that shows this code into their account. */
  approve({ person, device, code }) {
    const links = [...this.links.values()].filter((link) => link.code === code.replace('-', '') && !link.endpoint)
    if (links.length !== 1) throw new Failed(`${links.length || 'no'} sign-ins wait with the code of the ${device}`)
    const [link] = links
    link.endpoint = this.device({ person, device, key: link.key })
  }

  device({ person, device, key }) {
    const endpoint = { id: randomBytes(16), name: device, account: this.accounts.get(person), key, refs: new Map() }
    this.endpoints.set(endpoint.id.toString('hex'), endpoint)
    return endpoint
  }

  // The Groups.

  /** The reference by which the server knows a person or a device in one Space, always the same one. */
  ref(refs, space) {
    if (!refs.has(space)) refs.set(space, randomBytes(32))
    return refs.get(space)
  }

  async roleIn(space, account) {
    if (space.owner === account) return 'owner'
    return (await this.server.members(space.id)).get(this.ref(account.personRefs, space).toString('hex')) && 'member'
  }

  async list({ account }, request) {
    if (request.get(2) === 'usage') return map({ 1: [...this.spaces.values()].filter((space) => space.owner === account).length, 2: LIMITS.groups })
    const mine = []
    for (const space of this.spaces.values()) {
      const role = await this.roleIn(space, account)
      if (role) mine.push(map({ 1: space.id, 2: await this.stateOf(space), 3: role }))
    }
    // 3: a further device of a person needs nobody's approval.
    return map({ 1: mine, 3: 1 })
  }

  async stateOf(space) {
    if (space.state !== 'active' && this.server.running()) space.state = (await this.server.initialized(space.id)) ? 'active' : 'reserved'
    return space.state
  }

  /** Plus reserves a place and its server prepares an empty Group there, which only its owner's device can begin. */
  async reserve({ account }, request) {
    const creation = request.get(1).toString('hex')
    if (!Buffer.isBuffer(request.get(2))) throw new Refused(409, 'conflict')
    // Asked again, it waits for the same preparing. One that failed stays failed: this run is over anyway.
    if (!this.reservations.has(creation)) this.reservations.set(creation, this.prepare(creation, { id: randomBytes(16), owner: account, creation: request.get(1), deviceKey: request.get(2), state: 'reserved' }))
    const space = await this.reservations.get(creation)
    return map({ 1: space.id, 2: await this.stateOf(space), 3: 1, 4: 1000 })
  }

  async prepare(creation, space) {
    this.assigned.push(space.id)
    await this.server.assign(this.assigned)
    await this.server.stage(space.id, this.stageReceipt(space.id))
    this.spaces.set(creation, space)
    return space
  }

  stageReceipt(space) {
    const { nodeId, boot } = this.server
    return signRecord(
      map({ 1: 'mousse-spaces-assignment-v1', 2: this.issuer.id, 3: nodeId, 4: boot, 5: space, 6: 1, 7: 'stage', 8: map({ 1: LIMITS.members, 2: LIMITS.bytes }), 9: 1, 10: Date.now() + 20_000, 11: 1, 12: randomBytes(16) }),
      this.issuer.key
    )
  }

  async status({ account }, request) {
    const space = this.spaces.get(request.get(1).toString('hex'))
    if (space?.owner !== account) throw new Refused(404, 'not_found')
    return map({ 1: space.id, 2: await this.stateOf(space), 3: 1 })
  }

  /** Where a Group is, and a pass for one device to use it there. `over`: whether an app asked, or the bench for a client that has none. */
  async resolve(endpoint, request, over = 'bench') {
    const { account, name } = endpoint
    const purpose = request.get(4)
    const deviceKey = request.get(3)
    const space = [...this.spaces.values()].find(({ id }) => id.equals(request.get(2)))
    if (!space) throw new Refused(404, 'not_found')
    if (!this.server.running()) throw new Refused(503, 'no_capacity')
    const active = (await this.stateOf(space)) === 'active'
    const personRef = this.ref(account.personRefs, space)
    if (purpose === 'bot') {
      if (!active) throw new Refused(409, 'conflict')
      if (!Buffer.isBuffer(deviceKey) || deviceKey.length !== 65 || deviceKey[0] !== 4 || request.has(5) || request.has(7))
        throw new Refused(400, 'invalid')
      // Look up the bot and its owner in the same live roster, including on renewal after removal.
      const roster = await this.server.ask('settle', space.id, 1, 'roster')
      const hash = sha256(deviceKey)
      const member = space.owner === account || roster.get(5).some((row) => row.get(1).equals(personRef))
      if (!member || !roster.get(6).some((row) => row.get(1).equals(hash) && row.get(2).equals(personRef)))
        throw new Refused(404, 'not_found')
    } else {
      const role = await this.roleIn(space, account)
      if (purpose === 'initialize' ? role !== 'owner' || !deviceKey.equals(space.deviceKey) || !request.get(5)?.equals(space.creation) : purpose !== 'join' && (purpose !== 'open' || !role)) throw new Refused(404, 'not_found')
      if (purpose === 'join' ? role : (purpose === 'open') !== active) throw new Refused(409, 'conflict')
    }
    const issuedAt = Date.now()
    const pass = {
      passId: randomBytes(16), space: space.id, nodeId: this.server.nodeId, epoch: 1, personRef, deviceKey, purpose,
      issuedAt, expires: issuedAt + PASS_MS, endpointRef: this.ref(endpoint.refs, space), boot: this.staleBoot ?? this.server.boot,
      creation: purpose === 'initialize' ? space.creation : undefined, invite: purpose === 'join' ? request.get(7) : undefined
    }
    this.passes.push({ to: name, over, purpose, deviceKey: deviceKey.toString('hex'), boot: pass.boot.toString('hex') })
    return map({ 1: `wss://localhost:${this.ports.get(name) ?? this.server.port}`, 2: Buffer.from(this.server.key, 'hex'), 3: 1, 4: signPass({ issuer: this.issuer, ...pass }), 5: pass.expires })
  }

  /**
   * What the app around a native client does, for a client that has none: answers its `pass.needed` with the pass that
   * Plus has for `endpoint`. Somebody whose join was approved needs one to open the Group, no longer one to join.
   */
  passFor(endpoint) {
    const bytes = (hex) => hex && Buffer.from(hex, 'hex')
    const ask = async ({ spaceId, devicePublicKey, botPublicKey, botKeyHash, inviteId }, purpose) => {
      const key = bytes(purpose === 'bot' ? botPublicKey : devicePublicKey)
      if (purpose === 'bot' && (!key || sha256(key).toString('hex') !== botKeyHash)) throw new Refused(400, 'invalid')
      return this.resolve(endpoint, map({ 1: randomBytes(16), 2: bytes(spaceId), 3: key, 4: purpose, 7: purpose === 'join' ? bytes(inviteId) : undefined }))
    }
    return async (need) => {
      let purpose = need.purpose
      const answer = await ask(need, purpose).catch((refused) => {
        if (purpose !== 'join' || refused.message !== 'conflict') throw refused
        return ask(need, (purpose = 'open'))
      })
      const [origin, serverKey, , pass, expires] = [1, 2, 3, 4, 5].map((key) => answer.get(key))
      return {
        spaceId: need.spaceId, purpose, origin: origin.replace('wss:', 'https:'), serverKey: serverKey.toString('hex'), pass: pass.toString('hex'), expires,
        ...(purpose === 'bot' ? { botKeyHash: need.botKeyHash } : need.joinOpId && { joinOpId: need.joinOpId })
      }
    }
  }

  /** The fault of a parent that did not hear of its server's new start: it goes on giving passes for the one before. */
  keepBoot() {
    this.staleBoot = this.server.boot
  }

  /** The Group that is not among `known`, IDs in hex, once its owner's device has begun it. */
  group(known = []) {
    return until('the Group begins on the managed server', 60_000, async () => {
      for (const space of this.spaces.values()) if (!known.includes(space.id.toString('hex')) && (await this.stateOf(space)) === 'active') return space
    })
  }
}

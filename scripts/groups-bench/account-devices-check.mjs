// Live check of self-hosted account-wide Group membership (`groups.account`) against a real
// `mousse-spaces` server, real `mousse-spaces-client` binaries, and real `mousse-helper` binaries
// (built at `native/net-helper/ENGINE_COMMIT`), driven through desktop's `GroupService`,
// `GroupsAccountClient`, `AccountDeviceJoinCoordinator`, and capability gate.
//
//   node scripts/groups-bench/account-devices-check.mjs --server <mousse-spaces> --helper <mousse-helper> --out <folder>
//
// WHAT IS REAL:
//   - mousse-spaces server (`NetVerifier` / `mousse-net-core` checks)
//   - mousse-spaces-client binaries (owner and newcomer)
//   - mousse-helper binaries (owner and newcomer): real `account.groups.list{fresh}` verification
//     and real `account.groups.bind` identity-key signing
//   - desktop `GroupService`, `GroupsAccountClient`, `AccountDeviceJoinCoordinator`, and
//     `isAccountDevicesEnabled` / `canUseAccountDevices`
//
// WHAT IS STOOD IN:
//   - Only the Plus HTTP service (`scripts/groups-bench/plus.mjs` does not serve `/v1/account/keys`,
//     `/v1/account/member`, or `/v1/account/devices`). A local loopback TLS Plus stand-in below
//     serves those routes using the same CBOR contract as `mousse-helper/tests/common/plus_standin.rs`,
//     signing the account `KeyLink` chain, `DeviceList`, and `mousse-plus-fresh-v1` proof.
//     Every `list`, `chain`, `fresh_envelope`, and `binding` sent to `mousse-spaces` comes directly
//     from the real `mousse-helper` output (never copied directly from the stand-in).
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'
import { decodeCbor, encodeCbor, signedBy, signRecord } from './cbor.mjs'
import { Failed, plainEnv, run, until } from './lib.mjs'
import { Server } from './server.mjs'

const { values: option } = parseArgs({
  options: {
    server: { type: 'string' },
    helper: { type: 'string' },
    out: { type: 'string' }
  }
})
if (!option.server || !option.helper || !option.out) {
  throw new Error('--server, --helper, and --out are needed')
}

const root = resolve(import.meta.dirname, '../..')
const clientBinary = join(root, 'native/spaces-client/target/package/mousse-spaces-client')
const helperBinary = resolve(option.helper)
const out = resolve(option.out)
mkdirSync(out, { recursive: true })
const folder = mkdtempSync(join(tmpdir(), 'account-devices-'))
const place = (name) => join(folder, name)

const GRACE_MS = 24 * 60 * 60 * 1000
const ACCOUNT_ID = Buffer.alloc(16, 0xa1)
const ACCOUNT_HEX = ACCOUNT_ID.toString('hex')
const HEX_16 = /^[0-9a-f]{32}$/
const HEX_32 = /^[0-9a-f]{64}$/
const FRAME_JSON = 1

const b64u = (bytes) => Buffer.from(bytes).toString('base64url')
const hex = (bytes) => Buffer.from(bytes).toString('hex')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest()
const keyIdOf = (pub65) => sha256(pub65).subarray(0, 8)
const nowSec = () => Math.floor(Date.now() / 1000)
const must = (ok, why) => {
  if (!ok) throw new Failed(why)
}
const cborMap = (entries) => new Map(entries.filter(([, value]) => value !== undefined))
const sec1PublicKey = (publicKey) => {
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const raw = spki.subarray(spki.length - 65)
  must(raw.length === 65 && raw[0] === 0x04, 'expected 65-byte uncompressed P-256 public key')
  return raw
}

class Refused extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
  }
}

/** Generate a loopback TLS cert + CA so the release `mousse-helper` trusts `https://127.0.0.1`. */
async function createLoopbackTls(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const openssl = (...args) => run('/usr/bin/openssl', args, { cwd: dir, env: plainEnv() })
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes']
  writeFileSync(
    join(dir, 'leaf.ext'),
    'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n'
  )
  await openssl(
    'req', '-x509', ...ec,
    '-keyout', 'ca.key', '-out', 'ca.pem',
    '-days', '2', '-subj', '/CN=account-devices-plus-standin',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign'
  )
  await openssl('req', ...ec, '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=127.0.0.1')
  await openssl(
    'x509', '-req', '-in', 'leaf.csr',
    '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
    '-extfile', 'leaf.ext', '-days', '2', '-out', 'leaf.pem'
  )
  return {
    caPem: join(dir, 'ca.pem'),
    key: readFileSync(join(dir, 'leaf.key')),
    cert: readFileSync(join(dir, 'leaf.pem'))
  }
}

/**
 * STAND-IN for the Plus HTTP service (`mousse-helper/tests/common/plus_standin.rs` CBOR contract).
 * Only this HTTP server is stood in; `mousse-helper` itself fetches, pins, verifies, and signs
 * `binding` for `mousse-spaces`.
 */
class AccountPlusStandIn {
  constructor(tls) {
    this.tls = tls
    this.accountKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    this.accountPub = sec1PublicKey(this.accountKey.publicKey)
    this.accountKeyId = keyIdOf(this.accountPub)
    const t = nowSec()
    this.chain = [
      signRecord(
        cborMap([
          [1, 'mousse-plus-account-key-v1'],
          [2, this.accountKeyId],
          [3, 1],
          [4, this.accountPub],
          [5, t - 3600],
          [6, t - 3600]
        ]),
        this.accountKey.privateKey
      )
    ]
    this.links = new Map()
    this.endpoints = new Map()
    this.tokens = new Map()
    this.sequence = 1
    this.listSeqIssued = 0
    this.requests = []
    this.trouble = null
    this.waiters = new Set()
  }

  async start() {
    this.http = createHttpsServer({ key: this.tls.key, cert: this.tls.cert }, (req, res) => {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk)).on('end', async () => {
        let status = 200
        let code = null
        let answer
        try {
          answer = await this.handle(req, Buffer.concat(chunks))
        } catch (error) {
          status = error instanceof Refused ? error.status : 500
          code = error instanceof Refused ? error.message : 'internal'
          answer = cborMap([[1, code]])
          if (status === 500 && !this.trouble) this.trouble = error
        }
        this.requests.push({ method: req.method, path: req.url.split('?')[0], status, ...(code ? { code } : {}) })
        const bytes = encodeCbor(answer)
        res.writeHead(status, {
          'content-type': 'application/cbor',
          'cache-control': 'no-store',
          'content-length': bytes.length,
          connection: 'close'
        }).end(bytes)
      })
    })
    await new Promise((done, fail) => this.http.once('error', fail).listen(0, '127.0.0.1', done))
    this.port = this.http.address().port
    this.url = `https://127.0.0.1:${this.port}`
  }

  async stop() {
    for (const wake of this.waiters) wake()
    this.waiters.clear()
    if (!this.http) return
    const closed = new Promise((done) => this.http.close(done))
    this.http.closeAllConnections()
    await closed
    if (this.trouble) throw new Failed(`Plus stand-in broke: ${this.trouble.message}`)
  }

  memberCount() {
    return [...this.endpoints.values()].filter((e) => e.linked && e.member).length
  }

  approve(code, deviceName) {
    const clean = code.replace('-', '')
    const matches = [...this.links.values()].filter((link) => link.code === clean && !link.endpoint)
    must(matches.length === 1, `expected 1 pending Plus link for ${deviceName}, got ${matches.length}`)
    const link = matches[0]
    const endpoint = {
      id: randomBytes(16),
      name: deviceName,
      key: link.key,
      kind: link.kind,
      platform: link.platform,
      linked: true,
      member: null
    }
    this.endpoints.set(endpoint.id.toString('hex'), endpoint)
    link.endpoint = endpoint
    return endpoint
  }

  proven(envelope, domain, keyOf) {
    const recordBytes = envelope.get(1)
    const signature = envelope.get(2)
    const record = decodeCbor(recordBytes)
    const key = record.get(1) === domain && keyOf(record)
    if (!key || !signedBy(key, recordBytes, signature)) throw new Refused(401, 'unauthorized')
    return record
  }

  signDeviceList() {
    const t = nowSec()
    const members = [...this.endpoints.values()]
      .filter((e) => e.linked && e.member)
      .sort((a, b) => Buffer.compare(a.id, b.id))
      .map((e) => cborMap([[1, e.member], [2, e.platform]]))
    return signRecord(
      cborMap([
        [1, 'mousse-plus-devices-v1'],
        [2, this.accountKeyId],
        [3, ACCOUNT_ID],
        [4, 1], // epoch
        [5, this.sequence],
        [6, t],
        [7, t + 20 * 3600],
        [8, members]
      ]),
      this.accountKey.privateKey
    )
  }

  signFreshProof(endpointId, challenge, listBytes) {
    return signRecord(
      cborMap([
        [1, 'mousse-plus-fresh-v1'],
        [2, this.accountKeyId],
        [3, challenge],
        [4, sha256(listBytes)],
        [5, nowSec()],
        [6, endpointId]
      ]),
      this.accountKey.privateKey
    )
  }

  async handle({ method, url, headers }, body) {
    const path = url.split('?')[0]
    if (!/^1\.\d+$/.test(headers['mousse-plus-api'] ?? '')) throw new Refused(400, 'version')
    const read = () => {
      try {
        return decodeCbor(body)
      } catch {
        throw new Refused(400, 'invalid')
      }
    }

    if (method === 'POST' && path === '/v1/link/start') {
      const req = read()
      const id = randomBytes(16)
      const code = Array.from(randomBytes(8), (byte) => 'BCDFGHJKLMNPQRSTVWXZ'[byte % 20]).join('')
      this.links.set(id.toString('hex'), {
        key: req.get(1),
        platform: req.get(2) ?? 'bench',
        kind: req.get(3) ?? 1,
        code,
        endpoint: null
      })
      return cborMap([
        [1, id],
        [2, code],
        [3, `${this.url}/link`],
        [4, nowSec() + 600],
        [5, 250]
      ])
    }

    if (method === 'POST' && path === '/v1/link/poll') {
      const env = read()
      const link = (record) => this.links.get(record.get(2).toString('hex'))
      const found = link(this.proven(env, 'mousse-plus-link-v1', (record) => link(record)?.key))
      return found.endpoint
        ? cborMap([[1, 1], [2, found.endpoint.id], [3, 'mina@example.invalid']])
        : cborMap([[1, 0]])
    }

    if (method === 'POST' && path === '/v1/token') {
      const env = read()
      const epOf = (record) => this.endpoints.get(record.get(2).toString('hex'))
      const record = this.proven(env, 'mousse-plus-token-v1', (r) => epOf(r)?.key)
      if (record.get(3) !== this.url) throw new Refused(400, 'wrong_audience')
      const endpoint = epOf(record)
      if (!endpoint?.linked) throw new Refused(401, 'unlinked')
      const token = randomBytes(32).toString('base64url')
      this.tokens.set(token, endpoint)
      return cborMap([[1, token], [2, nowSec() + 3600]])
    }

    // Unauthenticated route in mousse-plus-client (`call_at("/v1/account/keys", None, None, ...)`).
    if (method === 'GET' && path === '/v1/account/keys') {
      return cborMap([[1, this.chain]])
    }

    const token = /^Bearer (.+)$/.exec(headers.authorization ?? '')?.[1]
    const endpoint = token && this.tokens.get(token)
    if (!endpoint) throw new Refused(401, 'unauthorized')

    if (method === 'GET' && path === '/v1/account') {
      return cborMap([
        [1, 1],
        [2, 'free'],
        [3, nowSec() + 86_400],
        [4, endpoint.id],
        [5, [...this.endpoints.values()].filter((e) => e.linked).length],
        [6, ACCOUNT_ID]
      ])
    }

    if (method === 'POST' && path === '/v1/account/member') {
      const req = read()
      const envelopeBytes = req.get(2)
      const env = decodeCbor(envelopeBytes)
      const recordBytes = env.get(1)
      const sig = env.get(2)
      const st = decodeCbor(recordBytes)
      if (
        st.get(1) !== 'mousse-account-member-v1' ||
        !st.get(2).equals(ACCOUNT_ID) ||
        !st.get(3).equals(endpoint.id) ||
        !st.get(4).equals(endpoint.key) ||
        !signedBy(st.get(5), recordBytes, sig)
      ) {
        throw new Refused(403, 'forbidden')
      }
      if (!endpoint.member || !endpoint.member.equals(envelopeBytes)) {
        endpoint.member = Buffer.from(envelopeBytes)
        this.sequence++
        for (const wake of this.waiters) wake()
        this.waiters.clear()
      }
      return cborMap([])
    }

    if (method === 'POST' && path === '/v1/account/devices') {
      const req = read()
      const challenge = req.get(4)
      if (challenge !== undefined) {
        if (!Buffer.isBuffer(challenge) || challenge.length !== 32) throw new Refused(400, 'invalid')
        const list = this.signDeviceList()
        const proof = this.signFreshProof(endpoint.id, challenge, list)
        return cborMap([[1, list], [2, proof]])
      }
      const knownSeq = req.get(2)
      const waitSecs = req.get(3) ?? 0
      if (knownSeq === this.sequence && waitSecs > 0) {
        await new Promise((resolveWait) => {
          const timer = setTimeout(() => {
            this.waiters.delete(done)
            resolveWait()
          }, 1000)
          const done = () => {
            clearTimeout(timer)
            resolveWait()
          }
          this.waiters.add(done)
        })
      }
      return cborMap([[1, this.signDeviceList()]])
    }

    throw new Refused(404, 'not_found')
  }
}

/** Minimal framed app-channel client for the real `mousse-helper` binary. */
class RealHelper {
  constructor(name, stateDir, plusUrl, caPem, filterFeatures) {
    this.name = name
    this.stateDir = stateDir
    this.plusUrl = plusUrl
    this.caPem = caPem
    this.filterFeatures = filterFeatures
    this.features = []
    this.next = 0
    this.waiting = new Map()
    this.events = []
    this.stderr = ''
  }

  async init(env) {
    // `init --app` exits with status 3 ("the app is gone") if stdin closes early, so unlike `lib.mjs`'s
    // `run()` (which ends stdin immediately), keep stdin open until `init` exits (matching process.ts).
    await new Promise((resolveInit, rejectInit) => {
      const child = spawn(
        helperBinary,
        ['--insecure-file-key', '--state', this.stateDir, 'init', '--app', '--profile', hex(randomBytes(16))],
        { cwd: this.stateDir, env, stdio: ['pipe', 'pipe', 'pipe'] }
      )
      let out = ''
      let err = ''
      child.stdout.on('data', (chunk) => {
        out = (out + String(chunk)).slice(-2000)
      })
      child.stderr.on('data', (chunk) => {
        err = (err + String(chunk)).slice(-2000)
      })
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        rejectInit(new Error(`helper ${this.name} init timed out`))
      }, 60_000)
      child.once('error', (error) => {
        clearTimeout(timer)
        rejectInit(error)
      })
      child.once('close', (code, signal) => {
        clearTimeout(timer)
        if (code === 0) resolveInit()
        else rejectInit(new Error(`mousse-helper init failed (${signal ?? code}): ${(err || out).trim()}`))
      })
    })
  }

  async start() {
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    const env = { ...plainEnv(), SSL_CERT_FILE: this.caPem, MOUSSE_NET_PLUS_URL: this.plusUrl }
    await this.init(env)
    this.child = spawn(
      helperBinary,
      ['--insecure-file-key', '--state', this.stateDir, 'serve', '--app', '--no-mdns', '--listen-ip', '127.0.0.1', '--port', '0', '--name', this.name],
      { cwd: this.stateDir, env, stdio: ['pipe', 'pipe', 'pipe'] }
    )
    this.child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + String(chunk)).slice(-4000)
    })
    this.child.stdin.on('error', () => {})
    let held = Buffer.alloc(0)
    this.child.stdout.on('data', (data) => {
      held = Buffer.concat([held, data])
      while (held.length >= 4 && held.length >= 4 + held.readUInt32BE(0)) {
        const end = 4 + held.readUInt32BE(0)
        const kind = held[4]
        const payload = held.subarray(5, end)
        held = held.subarray(end)
        if (kind !== FRAME_JSON) continue
        const msg = JSON.parse(payload.toString('utf8'))
        if (msg.ev) this.events.push(msg)
        const waiter = this.waiting.get(msg.re)
        if (waiter) {
          this.waiting.delete(msg.re)
          waiter(msg)
        }
      }
    })
    const hello = await this.request('hello', { proto: [1, 2], features: ['grant-roles'], name: this.name })
    // Filter through the exact same ENGINE_FEATURES allowlist used by `HelperConnection.features()`.
    this.features = this.filterFeatures(hello.features)
    must(
      this.features.includes('groups-slots'),
      `real helper ${this.name} filtered features missing groups-slots (raw: ${JSON.stringify(hello.features)}, filtered: ${JSON.stringify(this.features)})`
    )
    return hello
  }

  request(op, fields = {}) {
    const id = ++this.next
    const body = Buffer.from(JSON.stringify({ id, op, ...fields }))
    const head = Buffer.alloc(5)
    head.writeUInt32BE(body.length + 1, 0)
    head[4] = FRAME_JSON
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        rejectReq(new Error(`helper ${this.name} timed out on ${op}`))
      }, 30_000)
      this.waiting.set(id, (msg) => {
        clearTimeout(timer)
        resolveReq(msg)
      })
      this.child.stdin.write(Buffer.concat([head, body]))
    })
  }

  async stop() {
    if (!this.child) return
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.stdin.end()
      await new Promise((done) => {
        const timer = setTimeout(() => {
          this.child.kill('SIGKILL')
          done()
        }, 3000)
        this.child.once('close', () => {
          clearTimeout(timer)
          done()
        })
      })
    }
  }
}

async function loadDesktopModules() {
  const outfile = place('desktop-account-devices.mjs')
  await build({
    stdin: {
      contents: `
        export { filterEngineFeatures } from './src/shared/netEngine/local'
        export { GroupService } from './src/mms/groups/GroupService'
        export {
          ACCOUNT_DEVICES_CAPABILITY,
          ACCOUNT_DEVICES_TEST_ENABLE_ENV,
          AccountDevicesService,
          GROUPS_SLOTS_HELPER_FEATURE,
          GroupsAccountClient,
          canUseAccountDevices,
          isAccountDevicesEnabled,
          readGroupAccountDevicesFeatures
        } from './src/mms/groups/accountDevices/index'
      `,
      resolveDir: root,
      loader: 'ts'
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: {
      js: "import { createRequire as __mousseCreateRequire } from 'node:module'; const require = __mousseCreateRequire(import.meta.url);"
    }
  })
  return import(pathToFileURL(outfile).href)
}

const results = []
async function check(name, act) {
  const start = Date.now()
  try {
    await act()
    results.push({ name, passed: true, ms: Date.now() - start })
    console.log(`passed  ${name}`)
  } catch (error) {
    results.push({ name, passed: false, why: error.message, ms: Date.now() - start })
    console.log(`FAILED  ${name}\n        ${error.message}`)
  }
}

const children = []
function spawnSpyGroupService(GroupService, home, profileId) {
  const cwd = join(home, 'groups')
  const child = spawn(clientBinary, ['stdio'], { cwd, env: plainEnv(), stdio: ['pipe', 'pipe', 'ignore'] })
  children.push(child)
  const sentOps = []
  let held = Buffer.alloc(0)
  const origWrite = child.stdin.write.bind(child.stdin)
  child.stdin.write = (chunk, encoding, callback) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : undefined)
    held = Buffer.concat([held, bytes])
    while (held.length >= 4 && held.length >= 4 + held.readUInt32BE(0)) {
      const end = 4 + held.readUInt32BE(0)
      try {
        const frame = JSON.parse(held.subarray(5, end).toString('utf8'))
        sentOps.push({ op: frame.op, action: frame.input?.action ?? null })
      } catch {
        // Leave non-JSON frames out of the op log.
      }
      held = held.subarray(end)
    }
    return origWrite(chunk, encoding, callback)
  }
  const groups = new GroupService(profileId, home, () => undefined, () => child)
  return { groups, sentOps, child }
}

const serverLogs = []
const server = new Server({
  binary: resolve(option.server),
  folder: place('server'),
  log: (text) => serverLogs.push(String(text))
})

let plus
let ownerHelper, newcomerHelper
let ownerService, newcomerService
let ownerAccount, newcomerAccount
let envName

async function linkHelper(helper, deviceName) {
  const started = await helper.request('plus.link.start')
  const userCode = started.user_code
  must(typeof userCode === 'string' && userCode.length > 0, `plus.link.start gave no user_code: ${JSON.stringify(started)}`)
  plus.approve(userCode, deviceName)
  await until(`helper ${deviceName} links to Plus`, 20_000, async () => {
    const status = await helper.request('plus.status')
    return status.state === 'connected' ? true : undefined
  })
}

try {
  const desktop = await loadDesktopModules()
  const {
    ACCOUNT_DEVICES_CAPABILITY,
    ACCOUNT_DEVICES_TEST_ENABLE_ENV,
    AccountDevicesService,
    GROUPS_SLOTS_HELPER_FEATURE,
    GroupsAccountClient,
    GroupService,
    canUseAccountDevices,
    filterEngineFeatures,
    isAccountDevicesEnabled,
    readGroupAccountDevicesFeatures
  } = desktop
  envName = ACCOUNT_DEVICES_TEST_ENABLE_ENV

  console.log('[note] REAL: mousse-spaces server (NetVerifier), mousse-spaces-client (owner & newcomer), mousse-helper (owner & newcomer: real account.groups.list{fresh} & account.groups.bind), desktop GroupService, GroupsAccountClient, AccountDevicesService, AccountDeviceJoinCoordinator, ENGINE_FEATURES filter, capability gate')
  console.log('[stand-in] Only the Plus HTTP service is stood in over loopback TLS (GET /v1/account/keys, POST /v1/account/member, POST /v1/account/devices, link & token), matching mousse-helper/tests/common/plus_standin.rs. Every list, chain, fresh_envelope, and binding sent to mousse-spaces comes directly from the real mousse-helper.')

  const plusTls = await createLoopbackTls(place('plus-tls'))
  plus = new AccountPlusStandIn(plusTls)
  await plus.start()

  await server.prepare()
  const ownerPubHex = await server.keygen('owner.key')
  const otherPubHex = await server.keygen('other.key')
  const ownerDevicePub = Buffer.from(ownerPubHex, 'hex')
  const serverFingerprint = hex(sha256(Buffer.from(server.key, 'hex')))
  const { group: groupHex, ownerId } = await server.makeGroup({
    name: 'Atlas',
    owner: 'Mina',
    ownerKey: 'owner.key',
    member: 'Sam',
    memberPublicKey: otherPubHex
  })

  const ownerHome = place('owner-home')
  const newcomerHome = place('newcomer-home')
  server.provision(join(ownerHome, 'groups'), {
    profileId: hex(randomBytes(16)),
    groups: [groupHex],
    keys: { [groupHex]: 'owner.key' }
  })
  server.provision(join(newcomerHome, 'groups'), {
    profileId: hex(randomBytes(16)),
    groups: []
  })
  await server.start()

  ownerService = spawnSpyGroupService(GroupService, ownerHome, 'owner-profile')
  newcomerService = spawnSpyGroupService(GroupService, newcomerHome, 'newcomer-profile')
  ownerAccount = new GroupsAccountClient(ownerService.groups)
  newcomerAccount = new GroupsAccountClient(newcomerService.groups)

  let ownerHandle
  let newcomerGroupId
  let newcomerDevice

  await check('off: disabled by default and packaged builds, zero groups.account calls', async () => {
    delete process.env[ACCOUNT_DEVICES_TEST_ENABLE_ENV]
    must(isAccountDevicesEnabled() === false, 'isAccountDevicesEnabled() must be false when env var is unset')
    must(
      canUseAccountDevices([ACCOUNT_DEVICES_CAPABILITY], [GROUPS_SLOTS_HELPER_FEATURE]) === false,
      'canUseAccountDevices() must be false when desktop default is off'
    )
    must(
      isAccountDevicesEnabled({ env: { [ACCOUNT_DEVICES_TEST_ENABLE_ENV]: '1' }, packaged: true }) === false,
      'packaged builds must never enable account-devices even with the test env var'
    )

    const listed = await ownerService.groups.call('groups.list', {})
    must(Array.isArray(listed.groups) && listed.groups.length === 1, 'owner should list the provisioned Group')
    ownerHandle = listed.groups[0].groupId

    let helperCalls = 0
    let groupFeatureCalls = 0
    const offService = new AccountDevicesService({
      profileId: 'owner-profile',
      net: {
        helperFeatures: () => filterEngineFeatures(['front', 'account-access', 'groups-slots']),
        currentScope: () => ({ account: ACCOUNT_HEX, link: 1 }),
        onHelperStateChange: () => () => {},
        onHelperEvent: () => () => {},
        request: async () => {
          helperCalls++
          throw new Error('must not call helper when disabled')
        }
      },
      groups: {
        managed: (op, input, guard) => ownerService.groups.managed(op, input, guard),
        groupFeatures: async () => {
          groupFeatureCalls++
          return [ACCOUNT_DEVICES_CAPABILITY]
        }
      },
      storage: { read: () => null, write: () => {}, remove: () => {} },
      getCodec: () => ({
        encryptionRequired: true,
        canEncrypt: () => true,
        osProtected: () => true,
        encrypt: () => {
          throw new Error('should not encrypt when disabled')
        },
        decrypt: () => {
          throw new Error('should not decrypt when disabled')
        }
      })
    })
    offService.start()
    must(
      offService.enqueuePending({
        groupId: ownerHandle,
        memberId: ownerId,
        writerEndpoint: '4'.repeat(32),
        ticketId: '1'.repeat(32),
        secret: '2'.repeat(64),
        descriptor: 'desc',
        tagKey: '5'.repeat(64),
        binding: 'binding'
      }).added === false,
      'disabled AccountDevicesService must not enqueue tickets'
    )
    await offService.runTrigger('start')
    offService.handleGroupChanged('list')
    offService.dispose()
    must(helperCalls === 0 && groupFeatureCalls === 0, 'AccountDevicesService must make zero helper or groupFeatures calls when disabled')
    const accountOps = ownerService.sentOps.filter((entry) => entry.op === 'groups.account')
    must(accountOps.length === 0, `expected 0 groups.account calls when off, saw ${JSON.stringify(accountOps)}`)
  })

  const tag0 = hex(Buffer.alloc(16, 0x0a))
  const tag1 = hex(Buffer.alloc(16, 0x14))
  const tagKeyId = hex(Buffer.alloc(16, 0x07))
  const ticketId = hex(Buffer.alloc(16, 0x1e))
  const secret = hex(Buffer.alloc(32, 0x1f))

  await check('activation: real mousse-helper list/fresh/bind -> register, refresh, issue, challenge, redeem', async () => {
    process.env[ACCOUNT_DEVICES_TEST_ENABLE_ENV] = '1'
    must(isAccountDevicesEnabled() === true, 'expected test env var to enable unpackaged bench run')
    must(
      canUseAccountDevices([ACCOUNT_DEVICES_CAPABILITY], [GROUPS_SLOTS_HELPER_FEATURE]) === true,
      'expected canUseAccountDevices() true when all three flags are enabled'
    )

    ownerHelper = new RealHelper('owner-helper', place('owner-helper-state'), plus.url, plusTls.caPem, filterEngineFeatures)
    newcomerHelper = new RealHelper('newcomer-helper', place('newcomer-helper-state'), plus.url, plusTls.caPem, filterEngineFeatures)
    await ownerHelper.start()
    await newcomerHelper.start()
    must(
      canUseAccountDevices([ACCOUNT_DEVICES_CAPABILITY], ownerHelper.features) &&
        canUseAccountDevices([ACCOUNT_DEVICES_CAPABILITY], newcomerHelper.features),
      'expected canUseAccountDevices() true with filtered helper features from real hello'
    )

    await linkHelper(ownerHelper, 'owner')
    await until('owner member statement reaches Plus stand-in', 20_000, () => (plus.memberCount() >= 1 ? true : undefined))

    // Real helper output for owner's register: list, chain, and identity-signed binding.
    const ownerList1 = await ownerHelper.request('account.groups.list', { fresh: hex(randomBytes(32)) })
    must(
      ownerList1.state === 'ok' && ownerList1.fresh === true && Array.isArray(ownerList1.chain) && ownerList1.chain.length >= 1,
      `owner helper account.groups.list{fresh} failed: ${JSON.stringify(ownerList1)}`
    )
    const ownerBind = await ownerHelper.request('account.groups.bind', {
      group: groupHex,
      device_key: b64u(ownerDevicePub)
    })
    must(typeof ownerBind.binding === 'string' && ownerBind.binding.length > 0, `owner helper bind failed: ${JSON.stringify(ownerBind)}`)

    const registered = await ownerAccount.register({
      groupId: ownerHandle,
      tag: tag0,
      tagKeyId,
      binding: ownerBind.binding,
      list: ownerList1.list,
      chain: ownerList1.chain
    })
    must(registered.group === groupHex, `register group mismatch: ${registered.group}`)
    must(registered.member === ownerId, `register member mismatch: ${registered.member}`)
    must(
      registered.freshUntil === ownerList1.not_after * 1000 + GRACE_MS,
      `register freshUntil mismatch: ${registered.freshUntil} !== ${ownerList1.not_after * 1000 + GRACE_MS}`
    )

    // Link newcomer helper so Plus emits a newer DeviceList (sequence + 1) containing both computers.
    await linkHelper(newcomerHelper, 'newcomer')
    await until('both member statements reach Plus stand-in', 20_000, () => (plus.memberCount() >= 2 ? true : undefined))

    const ownerList2 = await ownerHelper.request('account.groups.list', { fresh: hex(randomBytes(32)) })
    must(
      ownerList2.state === 'ok' && ownerList2.order.sequence > ownerList1.order.sequence,
      `owner helper list2 did not advance sequence: ${JSON.stringify(ownerList2)}`
    )
    const refreshed = await ownerAccount.refresh({
      groupId: ownerHandle,
      list: ownerList2.list,
      chain: ownerList2.chain
    })
    must(refreshed.groupId === ownerHandle && refreshed.group === groupHex, 'refresh group mismatch')
    must(
      refreshed.freshUntil === ownerList2.not_after * 1000 + GRACE_MS,
      `refresh freshUntil mismatch: ${refreshed.freshUntil} !== ${ownerList2.not_after * 1000 + GRACE_MS}`
    )

    const issued = await ownerAccount.issue({
      groupId: ownerHandle,
      tag: tag1,
      ticketId,
      secret
    })
    must(issued.ticketId === ticketId, `issue ticketId mismatch: ${issued.ticketId}`)

    // Obtain the newcomer's journaled deviceKey so the real helper can sign the binding.
    const preChallenge = await newcomerAccount.challenge({
      operationId: 'acct-link-1',
      group: groupHex,
      member: ownerId,
      server: serverFingerprint,
      ticketId
    })
    must(HEX_32.test(preChallenge.challenge), `challenge is not 32-byte lowercase hex: ${preChallenge.challenge}`)
    must(preChallenge.expires > Date.now(), `challenge already expired: ${preChallenge.expires}`)

    const newcomerBind = await newcomerHelper.request('account.groups.bind', {
      group: groupHex,
      device_key: preChallenge.deviceKey
    })
    must(
      typeof newcomerBind.binding === 'string' && newcomerBind.binding.length > 0,
      `newcomer helper account.groups.bind failed: ${JSON.stringify(newcomerBind)}`
    )

    // Strictly read the `groups.features` `accountDevices` opt-in boolean (mousse-spaces#261) with no
    // fallback: bypassing the gate masks missing server echo.
    const serverEcho = await readGroupAccountDevicesFeatures(ownerService.groups, ownerHandle).catch(() => [])
    must(
      serverEcho.includes(ACCOUNT_DEVICES_CAPABILITY),
      'gated off: server echo not exposed'
    )

    // Drive redemption through the production AccountDevicesService (gate -> coordinator ->
    // real newcomer mousse-helper list{fresh} -> firstLinkGate -> real GroupsAccountClient redeem).
    const newcomerMeta = await newcomerHelper.request('account.groups.list', {})
    must(
      typeof newcomerMeta.account === 'string' && HEX_16.test(newcomerMeta.account) && typeof newcomerMeta.link === 'number',
      `newcomer helper returned unexpected scope: ${JSON.stringify(newcomerMeta)}`
    )
    const helperScope = { account: newcomerMeta.account, link: newcomerMeta.link }
    const attemptResults = []
    let rawStore = null
    const newcomerAccountDevices = new AccountDevicesService({
      profileId: 'newcomer-profile',
      net: {
        helperFeatures: () => newcomerHelper.features,
        currentScope: () => helperScope,
        onHelperStateChange: () => () => {},
        onHelperEvent: () => () => {},
        request: (op, fields) => newcomerHelper.request(op, fields)
      },
      groups: {
        managed: (op, input, guard) => newcomerService.groups.managed(op, input, guard),
        groupFeatures: async (groupId) => {
          void groupId
          return readGroupAccountDevicesFeatures(ownerService.groups, ownerHandle).catch(() => [])
        }
      },
      resolveTarget: () => ({
        operationId: 'acct-link-1',
        group: groupHex,
        server: serverFingerprint
      }),
      storage: {
        read: () => rawStore,
        write: (value) => {
          rawStore = value
        },
        remove: () => {
          rawStore = null
        }
      },
      getCodec: () => ({
        encryptionRequired: true,
        canEncrypt: () => true,
        osProtected: () => true,
        encrypt: (plain) => Buffer.from(plain, 'utf8'),
        decrypt: (stored) => stored.toString('utf8')
      }),
      onAttemptResult: (_groupId, _memberId, result) => {
        attemptResults.push(result)
      }
    })
    newcomerAccountDevices.start()
    must(
      newcomerAccountDevices.enqueuePending({
        groupId: groupHex,
        memberId: ownerId,
        writerEndpoint: '4'.repeat(32),
        ticketId,
        secret,
        descriptor: 'bench',
        tagKey: '5'.repeat(64),
        binding: newcomerBind.binding
      }).added === true,
      'failed to enqueue newcomer ticket on AccountDevicesService'
    )
    await newcomerAccountDevices.runTrigger('groups.slots.changed')
    newcomerAccountDevices.dispose()

    must(
      attemptResults.length === 1 && attemptResults[0].outcome === 'redeemed',
      `expected AccountDevicesService redeemed outcome, got ${JSON.stringify(attemptResults)}`
    )
    const redeemed = attemptResults[0]
    must(redeemed.mode === 'session', `expected session mode, got ${redeemed.mode}`)
    must(HEX_16.test(redeemed.deviceId), `redeem device is not 16-byte lowercase hex: ${redeemed.deviceId}`)
    must(
      typeof redeemed.freshUntil === 'number' && redeemed.freshUntil >= ownerList2.not_after * 1000 + GRACE_MS,
      `redeem freshUntil unexpected: ${String(redeemed.freshUntil)} (expected >= ${ownerList2.not_after * 1000 + GRACE_MS})`
    )
    newcomerDevice = redeemed.deviceId

    const newcomerGroups = await newcomerService.groups.call('groups.list', {})
    must(
      Array.isArray(newcomerGroups.groups) && newcomerGroups.groups.length === 1,
      `expected newcomer to list 1 activated Group, got ${JSON.stringify(newcomerGroups)}`
    )
    newcomerGroupId = newcomerGroups.groups[0].groupId

    // Prove the newly activated device can actually access the Group.
    await newcomerService.groups.call('groups.devices', { action: 'list', groupId: newcomerGroupId })
  })

  await check('removal: remove returns revoked device, access is refused, repeat remove returns null', async () => {
    must(Boolean(newcomerGroupId && newcomerDevice), 'cannot test removal without an activated newcomer device')

    // GroupsAccountClient.remove strictly checks exact keys {groupId, group, revoked}.
    const removed = await ownerAccount.remove({ groupId: ownerHandle, tag: tag1 })
    must(removed.groupId === ownerHandle && removed.group === groupHex, 'remove group mismatch')
    must(
      removed.revoked === newcomerDevice,
      `expected remove.revoked === ${newcomerDevice}, got ${String(removed.revoked)}`
    )

    const accessError = await newcomerService.groups
      .call('groups.devices', { action: 'list', groupId: newcomerGroupId })
      .then(() => null, (error) => error)
    must(accessError !== null, 'removed device must not keep Group access')
    must(
      accessError.code === 'access_denied',
      `expected access_denied after removal, got ${String(accessError.code ?? accessError.message)}`
    )

    const repeat = await ownerAccount.remove({ groupId: ownerHandle, tag: tag1 })
    must(repeat.groupId === ownerHandle && repeat.group === groupHex, 'repeat remove group mismatch')
    must(repeat.revoked === null, `expected repeat remove.revoked === null, got ${String(repeat.revoked)}`)
  })
} finally {
  if (envName) delete process.env[envName]
  await ownerHelper?.stop().catch(() => undefined)
  await newcomerHelper?.stop().catch(() => undefined)
  await ownerService?.groups.close().catch(() => undefined)
  await newcomerService?.groups.close().catch(() => undefined)
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  await server.stop().catch(() => undefined)
  await plus?.stop().catch(() => undefined)
  rmSync(folder, { recursive: true, force: true })
}

const failed = results.filter((r) => !r.passed)
if (failed.length) {
  if (plus?.requests.length) console.log('--- plus stand-in requests ---\n' + JSON.stringify(plus.requests.slice(-30)))
  if (ownerHelper?.stderr) console.log('--- owner helper stderr (tail) ---\n' + ownerHelper.stderr.slice(-1500))
  if (newcomerHelper?.stderr) console.log('--- newcomer helper stderr (tail) ---\n' + newcomerHelper.stderr.slice(-1500))
  if (serverLogs.length) console.log('--- server log (tail) ---\n' + serverLogs.join('').slice(-2000))
  process.exitCode = 1
} else {
  console.log(`ALL PASSED (${results.length}/${results.length})`)
}

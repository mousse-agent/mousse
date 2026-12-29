// A Group bot made on computer A that runs on computer B: the whole way with the real apps. A and B are two SIMULATED
// desktops on one Mousse ID, joined by mousse-net's real relay and Plus stand-in. B alone has a key and a model: a normal
// API provider whose address is a stand-in on loopback (the app's own cached model list says so). Each has a keyring of
// the run. Steps, people, bots, keys and answers are made up; system confirmations are SIMULATED (consent.mjs).
//
//   node scripts/groups-bench/two-computer-group-bot-check.mjs --server --client --helper --fleet --out
//
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { decodeCbor, encodeCbor } from './cbor.mjs'
import { Desktop } from './desktop.mjs'
import { GnomeKeyring } from './keyring.mjs'
import { Failed, sleep, until } from './lib.mjs'
import { ManagedServer } from './managed.mjs'
import { ModelStandin } from './model-standin.mjs'
import { turnOnNetworking } from './pairing.mjs'
import { Plus } from './plus.mjs'

const { values: option } = parseArgs({
  options: {
    server: { type: 'string' },
    client: { type: 'string' },
    helper: { type: 'string' },
    fleet: { type: 'string' },
    out: { type: 'string' }
  }
})
for (const key of ['server', 'client', 'helper', 'fleet', 'out']) {
  if (!option[key]) throw new Error(`--${key} is needed`)
}

const root = resolve(import.meta.dirname, '../..')
const out = resolve(option.out)
mkdirSync(out, { recursive: true })
const folder = mkdtempSync(join(tmpdir(), 'g2c-'))
const place = (name) => join(folder, name)
const id = () => randomBytes(16).toString('hex')
const redact = (text) =>
  String(text)
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<ip>')
    .replace(/\b[a-f0-9]{24,}\b/gi, (m) => `<hex:${m.length}>`)

let said = ''
const log = (who) => (text) => {
  said += redact(text).replace(/^(?=.)/gm, `[${who}] `)
}
const note = (text) => {
  const clean = redact(text)
  console.log(clean)
  said += `[bench] ${clean}\n`
}

/** Starts mousse-net's real PlusStandIn + hosted relay test binary and speaks newline-delimited JSON over stdio. */
class FleetProcess {
  constructor(binary) {
    this.binary = resolve(binary)
    this.waiters = []
    this.closed = false
  }
  async start(origin) {
    this.child = spawn(this.binary, ['--exact', 'run_bench_fleet', '--ignored', '--nocapture'], {
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.child.stderr.on('data', (chunk) => log('fleet-err')(chunk.toString()))
    this.child.on('exit', (code) => {
      this.closed = true
      while (this.waiters.length) this.waiters.shift().fail(new Error(`bench_fleet exited (${code})`))
    })
    this.lines = createInterface({ input: this.child.stdout })
    this.lines.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) {
        log('fleet')(trimmed + '\n')
        return
      }
      try {
        const msg = JSON.parse(trimmed)
        this.waiters.shift()?.done(msg)
      } catch {
        log('fleet')(trimmed + '\n')
      }
    })
    this.child.stdin.write(JSON.stringify({ origin }) + '\n')
    const reply = await this.next(60_000)
    if (!reply.standinUrl) throw new Failed(`bench_fleet did not start: ${JSON.stringify(reply)}`)
    this.standinUrl = reply.standinUrl
    return reply
  }
  next(ms = 15_000) {
    return new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error('bench_fleet timed out')), ms)
      this.waiters.push({
        done: (v) => (clearTimeout(timer), done(v)),
        fail: (e) => (clearTimeout(timer), fail(e))
      })
    })
  }
  async approve(code) {
    if (this.closed) throw new Failed('bench_fleet is not running')
    this.child.stdin.write(JSON.stringify({ approve: code }) + '\n')
    const reply = await this.next(15_000)
    if (!reply.approved) throw new Failed('bench_fleet did not approve sign-in code')
  }
  async stop() {
    if (!this.child || this.closed) return
    try {
      this.child.stdin.write(JSON.stringify({ stop: true }) + '\n')
      this.child.stdin.end()
    } catch {
      // ignore
    }
    await new Promise((done) => {
      const timer = setTimeout(() => (this.child.kill('SIGTERM'), done()), 5_000)
      this.child.once('exit', () => (clearTimeout(timer), done()))
    })
  }
}

/**
 * HTTP proxy at MOUSSE_NET_PLUS_URL:
 * - /v1/spaces/* is served by scripts/groups-bench/plus.mjs using the endpoint/account IDs from PlusStandIn.
 * - Everything else (link, token, account trust, device list, relays, directory slots) goes straight to PlusStandIn.
 */
class PlusProxy {
  constructor(plus, fleet) {
    this.plus = plus
    this.fleet = fleet
    this.accountsByHex = new Map()
    this.endpointsByHex = new Map()
  }
  async start(server) {
    this.plus.server = server
    this.http = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c)).on('end', async () => {
        const body = Buffer.concat(chunks)
        try {
          if (req.url?.startsWith('/v1/spaces/')) {
            await this.handleSpaces(req, res, body)
          } else {
            await this.forward(req, res, body)
          }
        } catch (error) {
          log('proxy')(error.stack || error.message)
          const bytes = encodeCbor(new Map([[1, 'internal']]))
          res.writeHead(500, { 'content-type': 'application/cbor', 'content-length': bytes.length, connection: 'close' }).end(bytes)
        }
      })
    })
    await new Promise((done, fail) => this.http.once('error', fail).listen(0, '127.0.0.1', done))
    this.port = this.http.address().port
    this.url = `http://127.0.0.1:${this.port}`
    await this.fleet.start(this.url)
    this.upstream = new URL(this.fleet.standinUrl)
  }
  async stop() {
    if (!this.http) return
    const closed = new Promise((done) => this.http.close(done))
    this.http.closeAllConnections()
    await closed
  }
  rawForward(method, path, headers, body) {
    return new Promise((done, fail) => {
      const outHeaders = { ...headers, host: this.upstream.host }
      delete outHeaders['transfer-encoding']
      outHeaders['content-length'] = String(body.length)
      const req = httpRequest(
        { hostname: this.upstream.hostname, port: this.upstream.port, method, path, headers: outHeaders },
        (res) => {
          const parts = []
          res.on('data', (p) => parts.push(p)).on('end', () => done({ status: res.statusCode ?? 500, headers: res.headers, body: Buffer.concat(parts) }))
        }
      )
      req.on('error', fail)
      if (body.length) req.write(body)
      req.end()
    })
  }
  async forward(req, res, body) {
    const up = await this.rawForward(req.method ?? 'GET', req.url ?? '/', req.headers, body)
    const headers = { 'content-length': up.body.length, connection: 'close' }
    if (up.headers['content-type']) headers['content-type'] = up.headers['content-type']
    if (up.headers['retry-after']) headers['retry-after'] = up.headers['retry-after']
    if (up.headers['cache-control']) headers['cache-control'] = up.headers['cache-control']
    res.writeHead(up.status, headers).end(up.body)
  }
  async resolveEndpoint(authHeader) {
    if (!authHeader) return undefined
    const up = await this.rawForward('GET', '/v1/account', { authorization: authHeader, 'mousse-plus-api': '1.1' }, Buffer.alloc(0))
    if (up.status !== 200) return undefined
    const decoded = decodeCbor(up.body)
    const endpointId = decoded.get(4)
    const accountId = decoded.get(6)
    if (!Buffer.isBuffer(endpointId) || !Buffer.isBuffer(accountId)) return undefined
    const accHex = accountId.toString('hex')
    let account = this.accountsByHex.get(accHex)
    if (!account) {
      account = { name: 'Mina', id: accountId, personRefs: new Map() }
      this.accountsByHex.set(accHex, account)
      this.plus.accounts.set(accHex, account)
    }
    const epHex = endpointId.toString('hex')
    let endpoint = this.endpointsByHex.get(epHex)
    if (!endpoint) {
      const label = this.endpointsByHex.size === 0 ? 'Studio' : this.endpointsByHex.size === 1 ? 'AGIbook' : `device-${this.endpointsByHex.size + 1}`
      endpoint = { id: endpointId, name: label, account, refs: new Map() }
      this.endpointsByHex.set(epHex, endpoint)
      this.plus.endpoints.set(epHex, endpoint)
    }
    return endpoint
  }
  async handleSpaces(req, res, body) {
    const endpoint = await this.resolveEndpoint(req.headers.authorization)
    if (!endpoint) {
      const bytes = encodeCbor(new Map([[1, 'unauthorized']]))
      return void res.writeHead(401, { 'content-type': 'application/cbor', 'content-length': bytes.length, connection: 'close' }).end(bytes)
    }
    const read = () => (body.length ? decodeCbor(body) : new Map())
    let answer
    if (req.url === '/v1/spaces/issuers') {
      answer = new Map([[1, 1], [2, [new Map([[1, this.plus.issuer.id], [2, this.plus.issuer.public]])]]])
    } else if (req.url === '/v1/spaces/list') {
      answer = await this.plus.list(endpoint, read())
    } else if (req.url === '/v1/spaces/reserve') {
      answer = await this.plus.reserve(endpoint, read())
    } else if (req.url === '/v1/spaces/status') {
      answer = await this.plus.status(endpoint, read())
    } else if (req.url === '/v1/spaces/resolve') {
      answer = await this.plus.resolve(endpoint, read(), 'http')
    } else {
      const bytes = encodeCbor(new Map([[1, 'not_found']]))
      return void res.writeHead(404, { 'content-type': 'application/cbor', 'content-length': bytes.length, connection: 'close' }).end(bytes)
    }
    const bytes = encodeCbor(answer)
    res.writeHead(200, { 'content-type': 'application/cbor', 'cache-control': 'no-store', 'content-length': bytes.length, connection: 'close' }).end(bytes)
  }
  approve(code) {
    return this.fleet.approve(code)
  }
}

/** Gives each simulated desktop its own display name via Linux `hostnamectl --pretty` on PATH. */
function setPrettyHostname(desktop, prettyName) {
  const binDir = join(desktop.home, 'bin')
  mkdirSync(binDir, { recursive: true })
  const script = join(binDir, 'hostnamectl')
  writeFileSync(script, `#!/bin/sh\necho ${JSON.stringify(prettyName)}\n`)
  chmodSync(script, 0o755)
  desktop.env.PATH = `${binDir}:${desktop.env.PATH}`
}

async function press(desktop, role, name, inside = 'body') {
  const spot = `(() => {
    const it = [...document.querySelectorAll(${JSON.stringify(inside)})]
      .flatMap((place) => [...place.querySelectorAll('[role=${role}]')])
      .filter((x) => {
        const n = x.getAttribute('aria-label') ?? x.innerText.trim()
        return (n === ${JSON.stringify(name)} || n.includes(${JSON.stringify(name)})) && x.checkVisibility()
      })
      .at(-1)
    if (!it || it.disabled || it.getAttribute('aria-disabled') === 'true') return null
    it.scrollIntoView({ block: 'nearest' })
    const r = it.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`
  await until(`"${name}" (${role}) can be pressed`, 20_000, async () => (await desktop.js(spot)) ?? undefined)
  await sleep(200)
  const { x, y } = await desktop.js(spot)
  await desktop.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  for (const type of ['mousePressed', 'mouseReleased']) {
    await desktop.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
  }
  await sleep(300)
}

const managed = { client: resolve(option.client), helper: resolve(option.helper) }
const server = new ManagedServer({ binary: resolve(option.server), folder: place('server'), log: log('server') })
const plus = new Plus({ people: [] })
const fleet = new FleetProcess(option.fleet)
const proxy = new PlusProxy(plus, fleet)
const keyringA = new GnomeKeyring({ home: place('ka'), log: log('keyring-a') })
const keyringB = new GnomeKeyring({ home: place('kb'), log: log('keyring-b') })
const desktopA = new Desktop({ home: place('computer-a'), log: log('app-a'), managed, keyring: keyringA })
let desktopB = new Desktop({ home: place('computer-b'), log: log('app-b'), managed, keyring: keyringB })
const MODEL = 'bench-agibook'
const ANSWER = 'The oven arrives on Tuesday.'
const model = new ModelStandin({ model: MODEL, oneShotReply: () => ANSWER })
const must = (ok, why) => {
  if (!ok) throw new Failed(why)
}
/** The same call as `desktop.request`, with the code of a refusal kept: an error loses it on its way out of the window. */
const coded = (desktop, method, params) => desktop.js(`window.mousse.platformRequest.request(${JSON.stringify(method)}, ${JSON.stringify(params)}).then((value) => ({ value }), (error) => ({ code: error?.code ?? String(error) }))`)
let groupsB
setPrettyHostname(desktopA, 'Studio')
setPrettyHostname(desktopB, 'AGIbook')

const picture = (name) => desktopA.picture(join(out, name + '.png'))
const dialog = () => desktopA.js(`document.querySelector('[role=dialog]')?.innerText.replace(/\\n+/g, ' / ') ?? ''`)
const results = []

async function check(name, act) {
  const start = Date.now()
  try {
    const more = await act()
    results.push({ name, passed: true, ms: Date.now() - start, ...(more ? { note: more } : {}) })
    note(`passed  ${name}${more ? '  ' + more : ''}`)
    return true
  } catch (error) {
    const why = error instanceof Error ? error.message : JSON.stringify(error)
    results.push({ name, passed: false, why: redact(why), ms: Date.now() - start })
    note(`FAILED  ${name}: ${why}`)
    note(`the model was asked: ${JSON.stringify(model.asked ?? [])}`)
    await picture('failed-' + results.length).catch(() => {})
    throw error
  }
}

/** As `check`, for something that is asked and need not hold: a no is written down as a gap, and the run goes on. */
async function observe(name, act) {
  const start = Date.now()
  try {
    const more = await act()
    results.push({ name, passed: true, ms: Date.now() - start, ...(more ? { note: more } : {}) })
    note(`passed  ${name}${more ? '  ' + more : ''}`)
  } catch (error) {
    results.push({ name, passed: true, gap: redact(error.message), ms: Date.now() - start })
    note(`GAP     ${name}: ${error.message}`)
    await picture('gap-' + results.length).catch(() => {})
  }
}

try {
  await check('managed server, PlusStandIn + hosted relay fleet, and proxy start', async () => {
    await Promise.all([keyringA.start(), keyringB.start(), model.start()])
    await server.prepare(plus.issuer.public)
    await proxy.start(server)
    await server.start()
  })

  await check('both simulated desktop apps prepare profiles and start', async () => {
    for (const d of [desktopA, desktopB]) {
      d.usePlus(proxy.url)
      // Work around Desktop.usePlus omitting consent.mjs alongside desktop-main.mjs.
      copyFileSync(join(root, 'scripts/groups-bench/consent.mjs'), join(d.root, 'scripts/groups-bench/consent.mjs'))
      const groupsDir = await d.makeProfile()
      if (d === desktopB) {
        groupsB = groupsDir
        // As the app itself keeps models newer than its own list. This one is served on loopback.
        writeFileSync(join(d.data, 'pi-catalog-cache.json'), JSON.stringify({ version: 1, piVersion: '9.9.9', checkedAt: Date.now(), providers: { moonshotai: [{
          id: MODEL, name: 'AGIbook model', api: 'openai-completions', provider: 'moonshotai', baseUrl: model.url + '/v1', reasoning: false, input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024
        }] } }))
      }
      server.provision(groupsDir, { profileId: id(), issuer: plus.issuer.public })
    }
    await Promise.all([desktopA.start(), desktopB.start()])
    await Promise.all([desktopA.enter(), desktopB.enter()])
    await Promise.all([desktopA.giveName('Mina'), desktopB.giveName('Mina')])
  })

  let spaceId, aGroupId, bGroupId
  await check('computer A signs in and creates Harbour Bakery', async () => {
    await desktopA.makeHostedGroup('Harbour Bakery', (code) => proxy.approve(code))
    const space = await plus.group()
    spaceId = space.id.toString('hex')
    await until('computer A lists Harbour Bakery with spaceId', 30_000, async () => {
      const res = await desktopA.request('groups.list', {}).catch(() => ({ groups: [] }))
      const found = (res.groups ?? []).find((g) => g.spaceId === spaceId)
      if (!found) return undefined
      aGroupId = found.groupId
      return found
    })
    note(`computer A group handle resolved (distinctFromSpaceId=${aGroupId !== spaceId})`)
  })

  let bNode
  await check('computer B signs in to the same account and both link automatically over hosted relay', async () => {
    await turnOnNetworking(desktopB)
    const link = await until('computer B starts Mousse ID sign-in', 30_000, async () => {
      try {
        return await desktopB.request('netEngine.plus.signIn', {})
      } catch (error) {
        if (error?.code === 'peer_offline') return undefined
        throw error
      }
    })
    const code = link.browserUrl || link.userCode
    if (!code) throw new Failed('computer B got no sign-in code')
    await proxy.approve(code)
    note('computer B sign-in approved')

    await until('computer A lists computer B as an automatic same-account computer (connected)', 90_000, async () => {
      const status = await desktopA.request('netEngine.status', {})
      const row = (status.devices ?? []).find((d) => d.automaticComputer === true)
      if (!row) return undefined
      bNode = row.node
      return row.state === 'connected' ? row : undefined
    }).catch(async (error) => {
      const [aStatus, bStatus] = await Promise.all([
        desktopA.request('netEngine.status', {}).catch(() => ({})),
        desktopB.request('netEngine.status', {}).catch(() => ({}))
      ])
      const brief = (s) => JSON.stringify({
        on: s.on,
        plus: s.plus?.state,
        account: s.account?.state,
        devices: (s.devices ?? []).map((d) => ({ name: d.name, state: d.state, auto: d.automaticComputer }))
      })
      note(`pair diag A=${brief(aStatus)} B=${brief(bStatus)}`)
      throw error
    })

    const aStatus = await desktopA.request('netEngine.status', {})
    const bRow = (aStatus.devices ?? []).find((d) => d.node === bNode)
    note(`computer A sees peer: name=${bRow?.name ?? '?'} automaticComputer=${bRow?.automaticComputer} state=${bRow?.state}`)
  })

  await check('computer B joins Harbour Bakery as the same member', async () => {
    await desktopB.request('groups.hosted.sync', {}).catch(() => undefined)
    await until('computer B sees Harbour Bakery', 60_000, async () => {
      const res = await desktopB.request('groups.list', {}).catch(() => ({ groups: [] }))
      const found = (res.groups ?? []).find((g) => g.spaceId === spaceId || g.name === 'Harbour Bakery')
      if (!found) await desktopB.request('groups.hosted.sync', {}).catch(() => undefined)
      return found || undefined
    })
    await desktopB.openChannel('Harbour Bakery', 'general')
    const bList = await desktopB.request('groups.list', {}).catch(() => ({ groups: [] }))
    const bGroup = (bList.groups ?? []).find((g) => g.spaceId === spaceId || g.name === 'Harbour Bakery')
    if (!bGroup?.groupId) throw new Failed('computer B did not list Harbour Bakery after openChannel')
    bGroupId = bGroup.groupId
    const bFeat = await desktopB.request('groups.features', { groupId: bGroupId }).catch((e) => ({ err: String(e?.code ?? e) }))
    const bPersonal = await desktopB.request('groups.personal.list', { groupId: bGroupId }).catch((e) => ({ err: String(e?.code ?? e) }))
    const keep = (arr) => (arr ?? []).filter((m) => /personal|private|rights|roles|features|audience/.test(m)).join(',')
    note(`computer B group handle resolved (distinctFromA=${bGroupId !== aGroupId} distinctFromSpaceId=${bGroupId !== spaceId} matchedSpaceId=${bGroup.spaceId === spaceId} discovered=${bGroup.discovered} features.private=${bFeat?.private} feat=[${bFeat.err ?? keep(bFeat.methods)}] personal=${bPersonal.err ?? (bPersonal.bots ?? []).map((b) => b.name).join(',')})`)
  })

  const BOT = 'Release helper'
  const generalOf = async (d, groupId) => {
    const info = await d.request('groups.info', { groupId })
    return { info, place: { groupId, channelId: info.channels.find((c) => c.isGeneral || c.name === 'general').channelId, memberId: info.myMemberId } }
  }
  const botsIn = async (d, groupId) => (await d.request('groups.info', { groupId })).bots.filter((b) => b.name === BOT)
  const sealed = () => (existsSync(join(groupsB, 'responders')) ? readdirSync(join(groupsB, 'responders')).filter((name) => name.endsWith('.sealed')).length : 0)
  const setAccess = async (level) => {
    const { devices } = await desktopB.request('deviceAccess.list', {})
    const row = devices.find((d) => d.kind !== 'phone')
    must(row, 'computer B lists no other computer')
    await desktopB.request('deviceAccess.set', { device: row.device, level, confirmed: true })
  }

  await check('B alone has a model that may answer in a Group', async () => {
    const added = await desktopB.js(`window.mousse.providers.instances.add({ driver: 'pi', config: { provider: 'moonshotai' } }).then((s) => window.mousse.providers.instances.setSecret(s.instanceId, 'made-up-key')).then((s) => s.instanceId)`)
    const { place: at } = await generalOf(desktopB, bGroupId)
    await until('B offers its model for a Group bot', 30_000, async () => {
      const { providers } = await desktopB.request('groups.responders.choices', at)
      return providers.some((p) => p.models.some((m) => m.id === MODEL)) || undefined
    })
    const own = await desktopA.request('groups.responders.choices', (await generalOf(desktopA, aGroupId)).place)
    must(!own.providers.length, 'computer A has a model of its own: ' + JSON.stringify(own.providers.map((p) => p.label)))
    return added
  })

  await check('without Full, A may not ask B, and Full lets it', async () => {
    const { place: at } = await generalOf(desktopA, aGroupId)
    const before = await coded(desktopA, 'groups.responders.choices', { ...at, node: bNode })
    must(before.code, 'B answered without Full')
    await setAccess('full')
    const there = await until('A reads what B can run', 60_000, async () => {
      const { value } = await coded(desktopA, 'groups.responders.choices', { ...at, node: bNode })
      return value
    })
    must(there.providers.length === 1 && there.providers[0].models.some((m) => m.id === MODEL), 'A is told of ' + JSON.stringify(there.providers.map((p) => [p.label, p.models.length])))
    must(!JSON.stringify(there).includes('made-up-key') && !JSON.stringify(there).includes('127.0.0.1'), 'the answer carries a key or an address')
    return `before: ${before.code}`
  })

  let botId
  await check('New group bot on A makes the bot on B, by its own screens', async () => {
    await desktopA.openChannel('Harbour Bakery', 'general')
    if (!(await desktopA.has('Add a bot'))) await desktopA.click('Channel info')
    await desktopA.click('Add a bot')
    await desktopA.click('Create group bot')
    await until('the wizard opens', 10_000, async () => /^New group bot/.test(await dialog()) || undefined)
    await desktopA.click('Next')
    await desktopA.fill('Bot name', BOT)
    await desktopA.click('Instructions')
    await desktopA.send('Input.insertText', { text: 'Answer questions about deliveries.' })
    await desktopA.click('Computer the new bot lives on')
    await press(desktopA, 'option', 'AGIbook')
    const picker = () => desktopA.js(`document.querySelector('[role=dialog] button[aria-label^="New bot\\'s model"]')?.getAttribute('aria-label') ?? ''`)
    const label = await until('the model can be picked', 30_000, async () => (await desktopA.js(`(() => { const b = document.querySelector('[role=dialog] button[aria-label^="New bot\\'s model"]'); return b && !b.disabled ? b.getAttribute('aria-label') : null })()`)) ?? undefined)
    await desktopA.click(label)
    await press(desktopA, 'option', 'AGIbook')
    await until('the model is picked', 5_000, async () => /AGIbook/.test(await picker()) || undefined)
    if (await desktopA.js(`!!document.querySelector('[role="listbox"][aria-label="Select model"]')`)) await desktopA.click(await picker())
    await picture('1-on-agibook')
    const from = Date.now()
    await desktopA.click('Create bot')
    await until('the wizard closes', 60_000, async () => {
      const now = await dialog()
      if (/Can’t confirm|No bot was made|Couldn’t|can’t run/.test(now)) throw new Failed('the wizard says: ' + now.slice(-300))
      return now ? undefined : true
    }, 50)
    const closed = Date.now() - from
    const [bot] = await until('A lists the bot', 20_000, async () => {
      const bots = await botsIn(desktopA, aGroupId)
      return bots.length ? bots : undefined
    }, 100)
    const listed = Date.now() - from
    botId = bot.botId
    must((await botsIn(desktopA, aGroupId)).length === 1, 'A lists it twice')
    must(sealed() === 1, `B keeps ${sealed()} bots`)
    await sleep(500)
    await picture('2-made')
    return `submit to closed ${closed} ms, listed in the Group ${listed} ms`
  })

  await check('B runs it, and A does not', async () => {
    const { place: at } = await generalOf(desktopB, bGroupId)
    const ready = await until('the bot listens on B', 60_000, async () => {
      const { bots } = await desktopB.request('groups.responders.list', at)
      const mine = bots.find((b) => b.botId === botId)
      return mine?.state === 'ready' ? mine : undefined
    })
    must(ready.model === MODEL && ready.instructions === 'Answer questions about deliveries.', 'B runs it with ' + JSON.stringify([ready.model, ready.instructions]))
    const { place: onA } = await generalOf(desktopA, aGroupId)
    must(!(await desktopA.request('groups.responders.list', onA)).bots.some((b) => b.botId === botId), 'A says it runs the bot')
    const found = await desktopA.request('groups.responders.find', { ...onA, botId })
    must(found.bot?.computer?.id === bNode && found.bot.state === 'ready', 'A finds it at ' + JSON.stringify(found.bot?.computer ?? found))
  })

  const asks = async (text) => {
    const { place: at } = await generalOf(desktopA, aGroupId)
    const replies = async () => (await desktopA.request('groups.open', { groupId: aGroupId, channelId: at.channelId, includeMeta: true })).messages.filter((m) => m.botId === botId)
    const before = (await replies()).length
    const from = Date.now()
    await desktopA.request('groups.send', { groupId: aGroupId, channelId: at.channelId, clientMessageId: id(), text: `@${BOT} ${text}`, mentions: [botId] })
    return { replies, before, from }
  }

  await check('nobody may ask it at first', async () => {
    model.resetStats()
    const { replies, before } = await asks('When does the oven come?')
    await sleep(5_000)
    must((await replies()).length === before && !model.stats.total, 'it answered somebody who was given nothing')
  })

  await check('allowed to, it answers once, from B', async () => {
    // Only a real press may change who can use a bot, so it goes through the screens as a person does it.
    await desktopA.openChannel('Harbour Bakery', 'general')
    if (!(await desktopA.has('Agent settings of ' + BOT))) await desktopA.click('Channel info')
    await desktopA.click('Agent settings of ' + BOT)
    await until('Agent settings open', 20_000, async () => (await desktopA.js(`!!document.querySelector('.group-agent [data-about-page="use"]')`)) || undefined)
    await until('A shows on which computer it runs', 20_000, async () => /AGIbook/.test(await desktopA.js(`document.querySelector('.group-agent')?.innerText ?? ''`)) || undefined)
    await picture('2c-agent-settings')
    const use = await desktopA.js(`(() => { const r = document.querySelector('.group-agent [data-about-page="use"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
    for (const type of ['mousePressed', 'mouseReleased']) await desktopA.send('Input.dispatchMouseEvent', { type, ...use, button: 'left', clickCount: 1 })
    await until('Can use opens', 20_000, async () => (await desktopA.js(`!!document.querySelector('[role=radiogroup][aria-label="Answer questions"]')`)) || undefined)
    await press(desktopA, 'radio', 'Everyone', '[role=radiogroup][aria-label="Answer questions"]')
    await picture('2d-can-use')
    await desktopA.armConsent()
    await desktopA.click('Save')
    await until('A has saved who can use it', 30_000, async () => {
      const said = await desktopA.js(`document.querySelector('.group-agent [data-about-page="use"]')?.innerText ?? ''`)
      if (/Not saved|Needs review|Not confirmed|Couldn’t save/.test(said)) throw new Failed('the app says: ' + said)
      return (said && !/Saving/.test(said)) || undefined
    })
    const given = await desktopA.request('groups.rights.read', { groupId: aGroupId, botId })
    must(given.abilities.some((one) => one.abilityId === 'answer' && one.to.some((to) => to.kind === 'everyone')), 'nobody was given it: ' + JSON.stringify(given.abilities))
    model.resetStats()
    const { replies, before, from } = await asks('And when does the oven come?')
    await until('the bot answers', 60_000, async () => (await replies()).length > before || undefined, 100)
    const took = Date.now() - from
    await sleep(3_000)
    const now = await replies()
    must(now.length === before + 1, `it answered ${now.length - before} times`)
    must(now.at(-1).text === ANSWER, 'it says ' + now.at(-1).text)
    must(model.stats.oneShot === 1 && model.stats.total === 1, 'the model was asked ' + JSON.stringify(model.stats))
    await picture('3-answered')
    return `answered after ${took} ms`
  })

  const settingsOnA = () => desktopA.js(`document.querySelector('.group-agent')?.innerText ?? ''`)
  const openSettingsOnA = async () => {
    if (await settingsOnA()) return
    if (!(await desktopA.has('Agent settings of ' + BOT))) await desktopA.click('Channel info')
    await desktopA.click('Agent settings of ' + BOT)
    await until('A shows on which computer it runs', 20_000, async () => /AGIbook/.test(await settingsOnA()) || undefined)
  }
  const pauseOnB = async () => {
    const { place: at } = await generalOf(desktopB, bGroupId)
    const { account } = await desktopB.request('groups.responders.list', at)
    await desktopB.request('groups.responders.pause', { ...at, botId, account })
  }
  const resumeOnB = async () => {
    const { info, place: at } = await generalOf(desktopB, bGroupId)
    const { account, bots } = await desktopB.request('groups.responders.list', at)
    const { state: _state, computer: _computer, botId: _botId, ...settings } = bots.find((b) => b.botId === botId)
    await desktopB.request('groups.responders.save', { ...at, ...settings, botId, account, opId: id(), expectedRevision: info.revision })
  }

  const showsPaused = (paused, most = 15_000) =>
    until(paused ? 'A shows the pause made on B' : 'A shows that B turned it on again', most, async () => /Paused/.test(await settingsOnA()) === paused || undefined, 100)

  await check('settings that stay open on A show a pause and a resume made on B', async () => {
    await openSettingsOnA()
    must(!/Paused/.test(await settingsOnA()), 'A says it is paused before')
    let from = Date.now()
    await pauseOnB()
    await showsPaused(true)
    const paused = Date.now() - from
    await picture('4-paused-on-b')
    from = Date.now()
    await resumeOnB()
    await showsPaused(false)
    const resumed = Date.now() - from
    await until('A shows that it is ready again', 15_000, async () => /Ready/.test(await settingsOnA()) || undefined, 100)
    await picture('5-resumed-on-b')
    return `pause shown after ${paused} ms, resume after ${resumed} ms`
  })

  await check('settings that stay open on B show a pause and a resume made on A', async () => {
    const { info } = await generalOf(desktopB, bGroupId)
    const onB = () => desktopB.js(`document.querySelector('.group-agent')?.innerText ?? ''`)
    await desktopB.openChannel(info.name, 'general')
    if (!(await desktopB.has('Agent settings of ' + BOT))) await desktopB.click('Channel info')
    await desktopB.click('Agent settings of ' + BOT)
    await until('B shows the bot ready', 20_000, async () => /Ready/.test(await onB()) || undefined, 100)
    await openSettingsOnA()
    let from = Date.now()
    await desktopA.click('Pause')
    await until('B shows the pause made on A', 15_000, async () => /Paused/.test(await onB()) || undefined, 100)
    const paused = Date.now() - from
    await showsPaused(true)
    from = Date.now()
    await desktopA.click('Resume')
    await until('B shows the resume made on A', 15_000, async () => /Ready/.test(await onB()) || undefined, 100)
    return `pause shown after ${paused} ms, resume after ${Date.now() - from} ms`
  })

  await check('settings that stay open on A follow a change of access alone, and a pause made without it', async () => {
    await openSettingsOnA()
    const revision = async () => (await desktopA.request('groups.info', { groupId: aGroupId })).revision
    const before = await revision()
    let from = Date.now()
    await setAccess('read')
    await until('A says that access is gone', 30_000, async () => /Needs Full|can’t be asked|can’t be used/.test(await settingsOnA()) || undefined, 100)
    const lost = Date.now() - from
    await pauseOnB()
    await sleep(3_000)
    must(!/Paused/.test(await settingsOnA()), 'A is told of a pause without access')
    from = Date.now()
    await setAccess('full')
    await until('A shows its settings again, with the pause', 60_000, async () => /AGIbook model[^]*Paused|Paused[^]*AGIbook model/.test(await settingsOnA()) || undefined, 100)
    const back = Date.now() - from
    await resumeOnB()
    await showsPaused(false)
    must((await revision()) === before, 'the Group changed too, so this says nothing of access alone')
    return `gone after ${lost} ms, back with the pause after ${back} ms`
  })

  await check('after B starts again it is the same bot, and answers', async () => {
    await openSettingsOnA()
    await desktopB.stop()
    await until('A shows that B is offline', 60_000, async () => /offline/.test(await settingsOnA()) || undefined)
    // What was asked while B was away is answered once it is back.
    model.resetStats()
    const { replies, before } = await asks('Is the oven still coming?')
    await desktopB.start()
    await until('the bot answers after the restart', 120_000, async () => (await replies()).length > before || undefined)
    await sleep(3_000)
    must((await replies()).length === before + 1, 'it answered more than once after the restart')
    must((await botsIn(desktopA, aGroupId)).length === 1 && sealed() === 1, 'the restart made another bot')
    await desktopB.enterAgain()
  })

  await check('settings that stayed open on A while B was away show a pause made right after', async () => {
    must(await settingsOnA(), 'the settings did not stay open')
    const from = Date.now()
    await pauseOnB()
    await showsPaused(true, 60_000)
    const paused = Date.now() - from
    await resumeOnB()
    await showsPaused(false)
    return `pause shown after ${paused} ms`
  })

  await check('a pause on B holds until A turns the bot on knowingly', async () => {
    const { place: at } = await generalOf(desktopB, bGroupId)
    const onB = async () => (await desktopB.request('groups.responders.list', at)).bots.find((b) => b.botId === botId)
    const { account } = await desktopB.request('groups.responders.list', at)
    await desktopB.request('groups.responders.pause', { ...at, botId, account })
    const { info, place: onA } = await generalOf(desktopA, aGroupId)
    const there = await until('A reaches B again', 60_000, async () => (await coded(desktopA, 'groups.responders.choices', { ...onA, node: bNode })).value)
    const edit = (more) => coded(desktopA, 'groups.responders.save', {
      ...onA, node: bNode, account: there.account, allowed: [onA.memberId], botId, name: BOT, instructions: 'Answer briefly.',
      instanceId: there.providers[0].instanceId, model: MODEL, opId: id(), expectedRevision: info.revision, ...more
    })
    const unaware = await edit({})
    must(unaware.code === 'stale_revision' && (await onB()).state === 'paused', 'an edit from A ended the pause: ' + JSON.stringify([unaware, (await onB()).state]))
    const { value } = await edit({ resume: true })
    must(value?.botId === botId, 'A could not turn it on again')
    await until('the bot listens again on B', 60_000, async () => (await onB()).state === 'ready' || undefined)
    must((await onB()).instructions === 'Answer briefly.', 'the change did not arrive')
  })

  await check('the same request sent twice makes one bot, and none is made once Full is gone', async () => {
    const { info, place: at } = await generalOf(desktopA, aGroupId)
    const { value: there } = await until('A reaches B again', 60_000, async () => {
      const now = await coded(desktopA, 'groups.responders.choices', { ...at, node: bNode })
      return now.value ? now : undefined
    })
    const { instanceId } = there.providers[0]
    const request = { ...at, node: bNode, account: there.account, allowed: [at.memberId], name: 'Second helper', instructions: '', instanceId, model: MODEL, opId: id(), expectedRevision: info.revision }
    const [first, again] = [await coded(desktopA, 'groups.responders.save', request), await coded(desktopA, 'groups.responders.save', request)]
    must(first.value?.botId && first.value.botId === again.value?.botId, 'they answered ' + JSON.stringify([first, again]))
    const named = async (name) => (await desktopA.request('groups.info', { groupId: aGroupId })).bots.filter((b) => b.name === name).length
    must((await named('Second helper')) === 1, 'there are two of it')
    await setAccess('read')
    const { revision } = await desktopA.request('groups.info', { groupId: aGroupId })
    const denied = await coded(desktopA, 'groups.responders.save', { ...request, name: 'Third helper', opId: id(), expectedRevision: revision })
    must(denied.code === 'not_available', 'without Full it answers ' + JSON.stringify(denied))
    must(!(await named('Third helper')) && sealed() === 2, 'a bot was made without Full')
    const { replies, before } = await asks('Do you still answer?')
    await until('the bot B runs already still answers', 60_000, async () => (await replies()).length > before || undefined)
    return `without Full: ${denied.code}`
  })
} catch (error) {
  note(`stopped: ${error instanceof Error ? error.message : JSON.stringify(error)}`)
} finally {
  await desktopA.stop().catch((e) => note('desktopA stop failed: ' + e.message))
  await desktopB.stop().catch((e) => note('desktopB stop failed: ' + e.message))
  await server.stop().catch((e) => note('server stop failed: ' + e.message))
  await proxy.stop().catch((e) => note('proxy stop failed: ' + e.message))
  await fleet.stop().catch((e) => note('fleet stop failed: ' + e.message))
  await model.close().catch((e) => note('model stop failed: ' + e.message))
  await Promise.all([keyringA, keyringB].map((k) => k.stop().catch((e) => note('keyring stop failed: ' + e.message))))
  writeFileSync(join(out, 'two-computer-log.txt'), said)
  writeFileSync(join(out, 'two-computer-results.json'), JSON.stringify(results, null, 2))
  rmSync(folder, { recursive: true, force: true })
}

const failed = results.filter((r) => !r.passed)
note(`${results.filter((one) => one.gap).length} gaps`)
note(failed.length ? `${failed.length} of ${results.length} failed` : `all ${results.length} passed`)
process.exit(failed.length ? 1 : 0)

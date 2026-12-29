// Screenshots of Mousse's "Add your bot" sheet on computer A showing a personal bot that lives on computer B, where
// A and B are two SIMULATED desktop instances signed in to the same Mousse ID account via mousse-net's real
// PlusStandIn + hosted mousse-relay (bench_fleet.rs) and a local managed Spaces server (managed.mjs + plus.mjs).
//
// Opt-in scratch verification script for PR #4363 (`groups-account-bots`). Not part of the default live check.
//
//   node scripts/groups-bench/cross-device-bots-check.mjs \
//     --server <mousse-spaces> --client <debug mousse-spaces-client> --helper <debug mousse-helper> \
//     --fleet <bench_fleet test binary> --out <folder>
//
// Linux, no display and nobody at the computer: system confirmations are SIMULATED (consent.mjs). All people, bots,
// and accounts are made up. Never logs IPs or network IDs.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { decodeCbor, encodeCbor } from './cbor.mjs'
import { Desktop } from './desktop.mjs'
import { Failed, sleep, until } from './lib.mjs'
import { ManagedServer } from './managed.mjs'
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
const folder = mkdtempSync(join(tmpdir(), 'groups-cross-device-'))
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
const desktopA = new Desktop({ home: place('computer-a'), log: log('app-a'), managed })
const desktopB = new Desktop({ home: place('computer-b'), log: log('app-b'), managed })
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
    await picture('failed-' + results.length).catch(() => {})
    throw error
  }
}

try {
  await check('managed server, PlusStandIn + hosted relay fleet, and proxy start', async () => {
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
      server.provision(groupsDir, { profileId: id(), issuer: plus.issuer.public })
    }
    await Promise.all([desktopA.start(), desktopB.start()])
    await Promise.all([desktopA.enter(), desktopB.enter()])
    await Promise.all([desktopA.giveName('Mina'), desktopB.giveName('Mina')])
  })

  let groupName = 'Harbour Bakery', spaceId, aGroupId, bGroupId
  await check('computer A signs in, waits for Plus helper link, and creates a Group with full offer', async () => {
    await turnOnNetworking(desktopA)
    const linkA = await until('computer A starts Mousse ID sign-in', 30_000, async () => {
      try {
        return await desktopA.request('netEngine.plus.signIn', {})
      } catch (error) {
        if (error?.code === 'peer_offline') return undefined
        throw error
      }
    })
    const codeA = linkA.browserUrl || linkA.userCode
    if (!codeA) throw new Failed('computer A got no sign-in code')
    await proxy.approve(codeA)
    note('computer A sign-in approved')
    await until('computer A Plus helper link is attached and connected', 60_000, async () => {
      const status = await desktopA.request('netEngine.status', {})
      return status.on && status.plus?.state === 'connected' && status.plus?.linkedAccount ? status : undefined
    })
    await sleep(1000)

    const hasFullOffer = (feat) => {
      const methods = Array.isArray(feat?.methods) ? feat.methods : []
      return (
        feat?.private === true &&
        methods.includes('groups.private.list') &&
        methods.includes('groups.personal.list') &&
        methods.includes('groups.personal.add')
      )
    }
    const createAndCheck = async (name, knownSpaces) => {
      await desktopA.makeHostedGroup(name)
      const space = await plus.group(knownSpaces)
      const sid = space.id.toString('hex')
      let gid
      await until(`computer A lists ${name} with spaceId`, 30_000, async () => {
        const res = await desktopA.request('groups.list', {}).catch(() => ({ groups: [] }))
        const found = (res.groups ?? []).find((g) => g.spaceId === sid)
        if (!found) return undefined
        gid = found.groupId
        return found
      })
      await desktopA.openChannel(name, 'general')
      const feat = await until(`computer A reads groups.features for ${name}`, 10_000, async () => {
        const f = await desktopA.request('groups.features', { groupId: gid }).catch(() => undefined)
        return f && hasFullOffer(f) ? f : undefined
      }).catch(() => desktopA.request('groups.features', { groupId: gid }).catch((e) => ({ err: String(e?.code ?? e) })))
      const ok = hasFullOffer(feat)
      const keep = (arr) => (arr ?? []).filter((m) => /personal|private|rights|roles|features|audience/.test(m)).join(',')
      note(`computer A created ${name} (distinctFromSpaceId=${gid !== sid} fullOffer=${ok} features.private=${feat?.private} feat=[${feat?.err ?? keep(feat?.methods)}])`)
      return { name, spaceId: sid, groupId: gid, ok }
    }

    // The first Group must offer private conversations at once (#4393): no second Group, no reload.
    const chosen = await createAndCheck('Harbour Bakery', [])
    if (!chosen.ok) throw new Failed('#4393: the first Group offers no private conversations')
    groupName = chosen.name
    spaceId = chosen.spaceId
    aGroupId = chosen.groupId
    return `group=${groupName}`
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

  await check('computer B joins the Group as the same member', async () => {
    await desktopB.request('groups.hosted.sync', {}).catch(() => undefined)
    await until(`computer B sees ${groupName}`, 60_000, async () => {
      const res = await desktopB.request('groups.list', {}).catch(() => ({ groups: [] }))
      const found = (res.groups ?? []).find((g) => g.spaceId === spaceId || g.name === groupName)
      if (!found) await desktopB.request('groups.hosted.sync', {}).catch(() => undefined)
      return found || undefined
    })
    await desktopB.openChannel(groupName, 'general')
    const bList = await desktopB.request('groups.list', {}).catch(() => ({ groups: [] }))
    const bGroup = (bList.groups ?? []).find((g) => g.spaceId === spaceId || g.name === groupName)
    if (!bGroup?.groupId) throw new Failed(`computer B did not list ${groupName} after openChannel`)
    bGroupId = bGroup.groupId
    const bFeat = await desktopB.request('groups.features', { groupId: bGroupId }).catch((e) => ({ err: String(e?.code ?? e) }))
    const bPersonal = await desktopB.request('groups.personal.list', { groupId: bGroupId }).catch((e) => ({ err: String(e?.code ?? e) }))
    const keep = (arr) => (arr ?? []).filter((m) => /personal|private|rights|roles|features|audience/.test(m)).join(',')
    note(`computer B group handle resolved (distinctFromA=${bGroupId !== aGroupId} distinctFromSpaceId=${bGroupId !== spaceId} matchedSpaceId=${bGroup.spaceId === spaceId} discovered=${bGroup.discovered} features.private=${bFeat?.private} feat=[${bFeat.err ?? keep(bFeat.methods)}] personal=${bPersonal.err ?? (bPersonal.bots ?? []).map((b) => b.name).join(',')})`)
  })

  // i437: a message written on B, the same person on the same verified Mousse ID, counts as read on A (fixed from
  // mousse-spaces 1aa2bd515a). A failure here fails the run.
  {
    const stepName = 'own message from B (same verified Mousse ID, Plus account-wide, not device approval) raises no unread badge on A'
    const start = Date.now()
    const spacesCommit = (() => {
      try {
        return readFileSync(join(root, 'native/spaces-client/SPACES_COMMIT'), 'utf8').trim()
      } catch {
        return 'unknown'
      }
    })()
    const HOME = groupName
    const badge = () =>
      desktopA.js(
        `document.querySelector('.groups-tree section[aria-label="${HOME}"] button[aria-label="Open #general"] small[aria-label$=" unread"]')?.textContent ?? ''`
      )
    const arrivedOnB = (channelId, text) =>
      until(`"${text}" is in #general on B`, 20_000, async () => {
        const page = await desktopB.request('groups.open', { groupId: bGroupId, channelId })
        return (page.messages ?? []).some((m) => m.text === text) || undefined
      })
    const counted = async (channelId, text, wanted, why) => {
      await arrivedOnB(channelId, text)
      await sleep(3000)
      const now = await badge()
      if (now !== wanted) throw new Failed(`${why}: the badge says "${now}", not "${wanted}"`)
      return now
    }
    try {
      const aInfo = await desktopA.request('groups.info', { groupId: aGroupId })
      const bList = await desktopB.request('groups.list', {})
      const bGeneral = (bList.groups ?? []).find((g) => g.groupId === bGroupId)?.channels?.find((c) => c.name === 'general')
      if (!bGeneral?.channelId) throw new Failed('computer B could not find #general channelId')
      if (!aInfo.channels.some((c) => c.name === 'design')) {
        await desktopA.request('groups.channels.create', {
          groupId: aGroupId,
          opId: id(),
          expectedRevision: aInfo.revision,
          name: 'design',
          memberIds: aInfo.members.map((m) => m.memberId),
          botIds: []
        })
      }
      await desktopA.openChannel(HOME, 'design')
      const msg = 'Written on AGIbook.'
      await desktopB.request('groups.send', {
        groupId: bGroupId,
        channelId: bGeneral.channelId,
        clientMessageId: id(),
        text: msg,
        mentions: []
      })
      const got = await counted(bGeneral.channelId, msg, '', 'B own-account message')
      await picture('i437-own-unread').catch(() => {})
      const detail = `spaces=${spacesCommit.slice(0, 12)} badge="${got}" step3=skipped (no second member or live bot responder in bench)`
      results.push({ name: stepName, passed: true, ms: Date.now() - start, note: detail })
      note(`passed  ${stepName}  ${detail}`)
    } catch (error) {
      await picture('i437-own-unread').catch(() => {})
      const why = error instanceof Error ? error.message : JSON.stringify(error)
      const detail = `spaces=${spacesCommit.slice(0, 12)} ${why}; step3=skipped (no second member or live bot responder in bench)`
      results.push({ name: stepName, passed: false, why: redact(detail), ms: Date.now() - start })
      note(`FAILED  ${stepName}: ${detail}`)
    }
  }

  await check('after B first opened the listed Group, a message from A shows on B without a reload, and again after one', async () => {
    // B opened it from the listed row (groups.info enrolls, then the window opens the enrolled handle). Its live watch
    // must carry what A writes next, with no reload; then a reload must show the same.
    await desktopB.openChannel(groupName, 'general')
    const text = 'Live from the desk ' + id().slice(0, 6)
    const aGeneral = (await desktopA.request('groups.info', { groupId: aGroupId })).channels.find((c) => c.isGeneral || c.name === 'general')
    await desktopA.request('groups.send', { groupId: aGroupId, channelId: aGeneral.channelId, clientMessageId: id(), text, mentions: [] })
    const shown = () => desktopB.js(`document.body.innerText.includes(${JSON.stringify(text)})`)
    await until('B shows it without a reload', 20_000, async () => (await shown()) || undefined)
    await picture('5-b-live').catch(() => {})
    await desktopB.send('Page.reload', {})
    await until('B reloads', 30_000, async () => (await desktopB.js(`!!document.querySelector('#root')?.children.length`)) || undefined)
    await desktopB.click('Chats')
    await desktopB.openChannel(groupName, 'general')
    await until('B shows it after the reload', 20_000, async () => (await shown()) || undefined)
    return 'live and after reload'
  })

  await check('A creates a local bot and B creates Travel planner', async () => {
    await desktopA.request('bots.create', {
      look: { colour: 'coral', accessory: 'none' },
      name: 'Notes helper',
      description: 'Drafts notes',
      clientRequestId: id()
    })
    await desktopB.request('bots.create', {
      look: { colour: 'teal', accessory: 'glasses' },
      name: 'Travel planner',
      description: 'Finds trips',
      clientRequestId: id()
    })
    // A second bot on B, so the picker after the add still has something of B's to offer.
    await desktopB.request('bots.create', {
      look: { colour: 'teal', accessory: 'none' },
      name: 'Recipe helper',
      description: 'Plans meals',
      clientRequestId: id()
    })
    await until('computer A lists B via groups.computers.list', 30_000, async () => {
      const res = await desktopA.request('groups.computers.list', {})
      const found = (res.computers ?? []).find((c) => c.node === bNode && !c.offline && !c.probing)
      return found || undefined
    }).catch(async (error) => {
      const [listRes, status] = await Promise.all([
        desktopA.request('groups.computers.list', {}).catch((e) => ({ err: String(e?.code ?? e) })),
        desktopA.request('netEngine.status', {}).catch(() => ({}))
      ])
      note(`computers.list diag accountSet=${!!listRes.account} plusLinked=${!!status.plus?.linkedAccount} accountState=${status.account?.state} count=${(listRes.computers ?? []).length} entries=${JSON.stringify((listRes.computers ?? []).map((c) => ({ name: c.name, offline: c.offline, probing: c.probing })))}`)
      throw error
    })
    let lastListLog = ''
    await until('groups.computers.bots.list on A returns Travel planner from B', 45_000, async () => {
      const res = await desktopA.request('groups.computers.bots.list', { groupId: aGroupId, spaceId, node: bNode })
      const line = `groups.computers.bots.list state=${res.state} joining=${res.joining ?? ''} bots=${(res.bots ?? []).map((b) => b.name).join(',')}`
      if (line !== lastListLog) {
        note(line)
        lastListLog = line
      }
      return res.state === 'ok' && (res.bots ?? []).some((b) => b.name === 'Travel planner' && !b.joined) ? res : undefined
    })
  })

  await check('A opens Add my bot and opens the Your bot picker showing both computers', async () => {
    await desktopA.openChannel(groupName, 'general')
    const dumpA = async (tag) => {
      const [caps, feat, personal] = await Promise.all([
        desktopA.request('groups.capabilities', {}).catch((e) => ({ err: String(e?.code ?? e) })),
        desktopA.request('groups.features', { groupId: aGroupId }).catch((e) => ({ err: String(e?.code ?? e) })),
        desktopA.request('groups.personal.list', { groupId: aGroupId }).catch((e) => ({ err: String(e?.code ?? e) }))
      ])
      const keep = (arr) => (arr ?? []).filter((m) => /personal|private|rights|roles|features|audience/.test(m)).join(',')
      note(`A diag (${tag}): caps=[${caps.err ?? keep(caps.capabilities)}] feat.private=${feat.private} feat=[${feat.err ?? keep(feat.methods)}] personal=${personal.err ?? (personal.bots ?? []).map((b) => b.name).join(',')}`)
      if (desktopB && tag === 'after-open-info') {
        const bAddClick = (await desktopB.has('Add a bot').catch(() => false)) || (await desktopB.click('Channel info', 3000).then(() => desktopB.has('Add a bot')).catch(() => false))
        note(`B diag: hasAddOwn=${bAddClick}`)
      }
    }
    if (!(await desktopA.has('Add a bot'))) await desktopA.click('Channel info')
    await dumpA('after-open-info')
    // The plus beside Bots opens a menu: Create group bot, Add my bot.
    const appeared = await until('the plus beside Bots appears', 10_000, async () => (await desktopA.has('Add a bot')) || undefined).catch(() => false)
    if (!appeared) throw new Failed('the plus beside Bots is missing in the first Group, with no reload')
    await desktopA.click('Add a bot')
    await desktopA.click('Add my bot', 20_000)
    await until('Add your bot sheet opens', 20_000, async () => /Add your bot/.test(await dialog()) || undefined)
    await desktopA.click('Your bot')
    await until('picker shows both Notes helper and Travel planner under On AGIbook', 25_000, async () => {
      const text = await desktopA.js(`document.querySelector('[role=listbox]')?.innerText ?? ''`)
      const hasA = text.includes('Notes helper')
      const hasB = text.includes('Travel planner')
      const hasGroup = text.includes('On AGIbook') || text.includes('On ')
      return hasA && hasB && hasGroup ? true : undefined
    })
    await sleep(300)
    await picture('1-picker')
  })

  await check('A picks Travel planner and loads its template from B', async () => {
    await press(desktopA, 'option', 'Travel planner')
    await until('B template loads in A sheet', 25_000, async () => /Answer questions/.test(await dialog()) || undefined)
    await sleep(300)
    await picture('2-remote-template')
  })

  await check('A tries to add Travel planner on B', async () => {
    await desktopA.armConsent()
    await desktopA.click('Add Travel planner')
    const outcome = await until('remote add settles', 45_000, async () => {
      const now = await dialog()
      if (!now) return 'closed'
      if (/Adding on /.test(now)) return undefined
      if (/Can’t confirm|could not|Nothing was|isn’t in|couldn’t|refused|unavailable|offline|still joining/i.test(now)) {
        return 'dialog: ' + now.slice(0, 200)
      }
      return undefined
    }).catch(() => 'timeout: ' + 'still waiting')
    await sleep(500)
    await picture('3-after-add')
    const [aInfo, bInfo, consent] = await Promise.all([
      desktopA.request('groups.info', { groupId: aGroupId }).catch(() => ({ bots: [] })),
      desktopB.request('groups.info', { groupId: bGroupId }).catch(() => ({ bots: [] })),
      desktopA.consentAnswers().catch(() => ({ confirmed: 0, cancelled: 0 }))
    ])
    const addedA = (aInfo.bots ?? []).filter((b) => b.name === 'Travel planner').length
    const addedB = (bInfo.bots ?? []).filter((b) => b.name === 'Travel planner').length
    note(`after-add outcome=${outcome} addedA=${addedA} addedB=${addedB} consentConfirmed=${consent.confirmed} consentCancelled=${consent.cancelled}`)
    if (outcome !== 'closed' || addedA !== 1 || addedB !== 1 || consent.confirmed !== 1)
      throw new Failed(`the add did not land once: ${outcome}; addedA=${addedA}; addedB=${addedB}; confirmed=${consent.confirmed}`)
    return `${outcome}; addedA=${addedA}; addedB=${addedB}`
  })

  await check('after a reload, A still shows Travel planner once and the picker still asks AGIbook', async () => {
    await desktopA.send('Page.reload', {})
    await until('the desktop window reloads', 30_000, async () => (await desktopA.js(`!!document.querySelector('#root')?.children.length`)) || undefined)
    await desktopA.click('Chats')
    await desktopA.openChannel(groupName, 'general')
    const info = await until('A lists the Group again', 30_000, () => desktopA.request('groups.info', { groupId: aGroupId }))
    const times = (info.bots ?? []).filter((b) => b.name === 'Travel planner').length
    if (times !== 1) throw new Failed(`after the reload A lists Travel planner ${times} times`)
    if (!(await desktopA.has('Add a bot'))) await desktopA.click('Channel info')
    await desktopA.click('Add a bot', 20_000)
    await desktopA.click('Add my bot', 20_000)
    await until('Add your bot sheet opens', 20_000, async () => /Add your bot/.test(await dialog()) || undefined)
    await desktopA.click('Your bot')
    // Travel planner is in the Group now, so only B's other bot is offered.
    const listed = await until('the picker still lists what AGIbook has', 25_000, async () => {
      const text = await desktopA.js(`document.querySelector('[role=listbox]')?.innerText ?? ''`)
      return text.includes('On AGIbook') && text.includes('Recipe helper') ? text : undefined
    })
    if (listed.includes('Travel planner')) throw new Failed('after the reload the picker still offers Travel planner, which is in the Group')
    await sleep(300)
    await picture('4-after-reload')
    return `travelPlanner=${times}`
  })
} catch (error) {
  note(`stopped: ${error instanceof Error ? error.message : JSON.stringify(error)}`)
} finally {
  await desktopA.stop().catch((e) => note('desktopA stop failed: ' + e.message))
  await desktopB.stop().catch((e) => note('desktopB stop failed: ' + e.message))
  await server.stop().catch((e) => note('server stop failed: ' + e.message))
  await proxy.stop().catch((e) => note('proxy stop failed: ' + e.message))
  await fleet.stop().catch((e) => note('fleet stop failed: ' + e.message))
  writeFileSync(join(out, 'cross-device-log.txt'), said)
  writeFileSync(join(out, 'cross-device-results.json'), JSON.stringify(results, null, 2))
  rmSync(folder, { recursive: true, force: true })
}

const failed = results.filter((r) => !r.passed)
note(failed.length ? `${failed.length} of ${results.length} failed` : `all ${results.length} passed`)
process.exit(failed.length ? 1 : 0)

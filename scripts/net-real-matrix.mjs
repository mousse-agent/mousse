#!/usr/bin/env node
/**
 * The connection ways between two real computers, end to end, through their running Mousse services: the
 * pre-release check for networking on real machines and real networks. Opt in: only a person or an agent runs it.
 *
 *   node scripts/net-real-matrix.mjs --peer <ssh host> [--ways lan,tailnet,tunnel,ssh] [--dirs ab,ba]
 *     [--steps connect,threads,send,restart,remove] [--b-thread <id>] [--a-thread <id>] [--leave lan]
 *     [--ssh-target <user@host>] [--ssh-profile <selector>] [--ssh-target-back ...] [--ssh-profile-back ...]
 *     [--connect-ms 45000] [--json <file>]
 *
 * A is this computer, B is `--peer` (reached with `ssh`, keys only). Both run Mousse with networking on. The script
 * drives both through `mousse-cli net-engine` and `mousse-cli bridge`, the same calls as Settings > Devices and a
 * thread window. For each way and direction (`ab`: A uses B; `ba`: B uses A) it:
 *
 *   pair      ends any pairing between the two, then pairs them again over that way alone: B invites with
 *             `--way <way>` and A joins (`ssh` adds over SSH instead), so the connection that comes up proves it
 *   connect   waits until A's row for B is online over that way: ms to connect, the way and the round trip
 *   threads   lists B's threads from A (`bridge threads`)
 *   send      sends a message to a thread on B and times the streamed answer (`bridge attach`). Give a thread
 *             there that has a model (`--b-thread`, or `--a-thread` for `ba`): one made over the bridge has none
 *             unless that computer has a default model
 *   restart   stops A's network helper; the service starts it again; ms until A is back online over the way
 *   remove    ends the pairing from A and checks that B drops it or shows it as removed
 *
 * One line per step: PASS, FAIL or SKIP, the way and direction, the time, and the exact error; `--json` also writes
 * every result. `--leave lan` pairs the two again over the same network at the end. Each way's pairing is made and
 * ended for real: run it when nobody needs the connection between the two. Ways: lan, tailnet (B's tailnet switch
 * goes on), tunnel (needs a tunnel route on B), ssh. CI covers the machine-free part with scripts/xdev-e2e.mjs
 * (Docker, a fake LAN and relay).
 */
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const opt = (name, fallback) => {
  const at = argv.indexOf(`--${name}`)
  return at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : fallback
}
const has = (name) => argv.includes(`--${name}`)
if (has('help') || !opt('peer')) {
  process.stdout.write(`${readHeader()}\n`)
  process.exit(opt('peer') ? 0 : 2)
}

const PEER = opt('peer')
const WAYS = opt('ways', 'lan,tailnet,tunnel,ssh').split(',').filter(Boolean)
const DIRS = opt('dirs', 'ab,ba').split(',').filter(Boolean)
const STEPS = new Set(opt('steps', 'connect,threads,send,restart,remove').split(','))
const CONNECT_MS = Number(opt('connect-ms', '45000'))
const SEND_MS = Number(opt('send-ms', '180000'))
const PROMPT = opt('prompt', 'Spell the word pong backwards. Reply with that one word only.')

// ---------------------------------------------------------------------------------------------------------------
// The two computers

const remoteCli = (() => {
  const uname = spawnSync('ssh', ['-o', 'BatchMode=yes', PEER, 'uname -s'], { encoding: 'utf8' }).stdout.trim()
  return opt('b-cli', uname === 'Darwin' ? '/Applications/Mousse.app/Contents/MacOS/Mousse --cli' : 'mousse-cli')
})()
const SIDES = {
  a: { name: 'A', remote: false, cli: opt('a-cli', 'mousse-cli') },
  b: { name: 'B', remote: true, cli: remoteCli }
}
const other = (side) => (side === SIDES.a ? SIDES.b : SIDES.a)

const quote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`
/** Lines a Mousse binary prints around a command that are not its output (GPU cache, Wayland teardown). */
const NOISE = /gpu_persistent_cache|zwp_|^warning: queue|^\s+zwp|^\[\d+:\d+\//

function sh(side, command, { timeoutMs = 120_000, input } = {}) {
  const run = side.remote
    ? spawnSync('ssh', ['-o', 'BatchMode=yes', PEER, command], { encoding: 'utf8', timeout: timeoutMs, input })
    : spawnSync('bash', ['-c', command], { encoding: 'utf8', timeout: timeoutMs, input })
  const clean = (text) => (text ?? '').split('\n').filter((line) => !NOISE.test(line)).join('\n').trim()
  return { code: run.status ?? -1, out: clean(run.stdout), err: clean(run.stderr) || (run.error ? String(run.error) : '') }
}

/** `mousse-cli --json <args>` on `side`: its JSON documents (one per line or one whole), or its error. */
function cli(side, args, opts) {
  const run = sh(side, `${side.cli} --json ${args.map(quote).join(' ')}`, opts)
  const docs = []
  for (const chunk of run.out ? [run.out, ...run.out.split('\n')] : []) {
    try {
      docs.push(JSON.parse(chunk))
      if (chunk === run.out) break
    } catch {
      /* not one document */
    }
  }
  const error = run.code === 0 ? undefined : errorText(run.err || run.out)
  return { ok: run.code === 0, docs, error, raw: run.out }
}

function errorText(text) {
  try {
    const parsed = JSON.parse(text)
    return `${parsed.code ?? 'error'}: ${parsed.error ?? parsed.message ?? text}`
  } catch {
    return text.split('\n').filter(Boolean).slice(-1)[0] ?? 'failed'
  }
}

/** Runs an interactive command in a terminal on `side`, answering each prompt that matches. */
function interactive(side, args, answers, timeoutMs = 120_000) {
  const command = `${side.cli} ${args.map(quote).join(' ')}`
  const child = side.remote
    ? spawn('ssh', ['-tt', '-o', 'BatchMode=yes', PEER, command])
    : spawn('script', ['-qfec', command, '/dev/null'])
  let seen = ''
  let answered = 0
  const done = new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGINT'), timeoutMs)
    const onData = (data) => {
      seen += data.toString()
      for (const [pattern, reply] of answers.slice(answered)) {
        const hits = seen.match(new RegExp(pattern.source, 'g'))?.length ?? 0
        const asked = answers.slice(0, answered).filter(([p]) => p.source === pattern.source).length
        if (hits > asked) {
          child.stdin.write(typeof reply === 'function' ? reply(seen) : reply)
          answered++
        } else break
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, out: seen.split('\n').filter((line) => !NOISE.test(line)).join('\n') })
    })
  })
  done.output = () => seen
  // Ctrl+C in its terminal: an invite then cancels its invitation, as at a keyboard.
  done.stop = () => child.stdin.write('\x03')
  return done
}

function status(side) {
  const run = cli(side, ['net-engine', 'status'])
  if (!run.ok || !run.docs[0]) throw new Error(`${side.name}: net-engine status failed: ${run.error}`)
  return run.docs[0]
}
const devices = (side) => cli(side, ['net-engine', 'devices']).docs.flat().filter((doc) => doc && doc.node)
/** The row on `side` that uses `peer` (its identity), preferring one it dials. */
function rowFor(side, peer) {
  const rows = devices(side).filter((row) => peer.identity.startsWith(row.shortId) && row.state !== 'removed')
  return rows.find((row) => row.direction !== 'in' && !row.automaticComputer) ?? rows.find((row) => row.direction !== 'in') ?? rows[0]
}

const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/
const TAILNET = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./
function wayRoutes(info) {
  const tcp = (info.routes ?? []).filter((route) => route.startsWith('tcp://'))
  const host = (route) => route.slice('tcp://'.length).split(':')[0]
  return {
    lan: tcp.filter((route) => PRIVATE.test(host(route)) && !host(route).startsWith('172.17.')),
    tailnet: tcp.filter((route) => TAILNET.test(host(route))),
    tunnel: (info.routes ?? []).filter((route) => route.startsWith('wss://'))
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Results

const results = []
function record(way, dir, step, outcome) {
  const entry = { way, dir, step, ...outcome }
  results.push(entry)
  const word = outcome.skip ? 'SKIP' : outcome.ok ? 'PASS' : 'FAIL'
  const bits = [
    word.padEnd(4),
    `${way}/${dir}`.padEnd(14),
    step.padEnd(9),
    outcome.ms !== undefined ? `${outcome.ms} ms` : '',
    outcome.route ? `via ${outcome.route}` : '',
    outcome.rtt !== undefined ? `rtt ${outcome.rtt} ms` : '',
    outcome.error ?? outcome.skip ?? ''
  ]
  process.stdout.write(`${bits.filter(Boolean).join('  ')}\n`)
  return entry
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Waits until `side`'s row for `peer` is online, over `way` when given. */
async function waitOnline(side, peer, way, timeoutMs = CONNECT_MS) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeoutMs) {
    last = rowFor(side, peer)
    if (last?.online && (!way || routeWay(last) === way))
      return { ok: true, ms: Date.now() - started, route: last.route, rtt: last.rttMs, row: last }
    await sleep(1000)
  }
  const failed = last?.routeChoice?.checks?.filter((check) => check.failed).map((check) => check.key)
  return {
    ok: false,
    ms: Date.now() - started,
    route: last?.route,
    error: last
      ? `not online over ${way ?? 'any way'} (state ${last.state}${last.online ? `, online over ${last.route}` : ''}${failed?.length ? `, checks failed: ${failed.join(',')}` : ''})`
      : 'no row for the other computer'
  }
}
/** The way a row's live connection uses, in the matrix's words. */
function routeWay(row) {
  const route = String(row.route ?? '')
  if (route === 'lan' || route === 'tailnet' || route === 'ssh' || route === 'quic' || route === 'relay') return route
  if (route === 'tunnel' || route.startsWith('wss')) return 'tunnel'
  if (route === 'public') return 'public'
  return route
}

// ---------------------------------------------------------------------------------------------------------------
// Steps

async function pair(from, to, inviteWay = 'lan') {
  const started = Date.now()
  const host = interactive(to, ['--json', 'net-engine', 'invite', '--way', inviteWay], [[/next to you\? \[y\/N\]/, 'y\r']], 180_000)
  let uri
  for (let i = 0; i < 30 && !uri; i++) {
    await sleep(1000)
    uri = host.output().match(/"uri"\s*:\s*"([^"]+)"/)?.[1]
  }
  if (!uri) {
    host.stop()
    await host
    return { ok: false, ms: Date.now() - started, error: `no invitation link appeared: ${lastLine(host.output())}` }
  }
  const join = await interactive(from, ['net-engine', 'join', uri, '--both', '--yes'], [
    [/id on the other computer's screen\? \[y\/N\]/, 'y\r'],
    [/Connect\? \[y\/N\]/, 'y\r']
  ])
  if (join.code !== 0) host.stop()
  const hosted = await host
  if (join.code !== 0) return { ok: false, ms: Date.now() - started, error: lastLine(join.out) }
  if (hosted.code !== 0) return { ok: false, ms: Date.now() - started, error: `invite: ${lastLine(hosted.out)}` }
  return { ok: true, ms: Date.now() - started }
}
const lastLine = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean).slice(-1)[0] ?? ''

async function threads(side, row) {
  const started = Date.now()
  const run = cli(side, ['bridge', 'threads', row.node], { timeoutMs: 60_000 })
  return run.ok ? { ok: true, ms: Date.now() - started } : { ok: false, ms: Date.now() - started, error: run.error }
}

async function send(side, row, thread = opt(side === SIDES.a ? 'b-thread' : 'a-thread')) {
  const started = Date.now()
  if (!thread) {
    // A thread made over the bridge has no model unless the other computer has a default one: pass --b-thread
    // (--a-thread for ba) with a thread there that has a model.
    const made = cli(side, ['bridge', 'create', row.node, `net-matrix ${new Date().toISOString()}`], { timeoutMs: 60_000 })
    thread = findThreadId(made.docs)
    if (!made.ok || !thread) return { ok: false, ms: Date.now() - started, error: made.error ?? `create gave no thread: ${made.raw.slice(0, 200)}` }
  }
  // Watch first, so the answer's first event is seen; the answer the prompt asks for is not in the prompt.
  const command = `${side.cli} --json bridge attach ${quote(row.node)} ${quote(thread)}`
  const watch = side.remote ? spawn('ssh', ['-o', 'BatchMode=yes', PEER, command]) : spawn('bash', ['-c', command])
  let sentAt
  let seen = ''
  const outcome = new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, error: `no streamed answer within ${SEND_MS} ms` }), SEND_MS)
    watch.stdout.on('data', (data) => {
      seen += data.toString()
      if (sentAt === undefined) return
      const lines = seen.split('\n')
      seen = lines.pop() ?? ''
      for (const line of lines) {
        if (/gnop/i.test(line)) {
          clearTimeout(timer)
          return resolve({ ok: true })
        }
        const failed = line.match(/"phase":"failed"[^}]*?"error":"([^"]+)"|"error":"([^"]+)"[^}]*?"phase":"failed"/)
        if (failed && line.includes(`"updatedAt":"${new Date(sentAt).toISOString().slice(0, 15)}`)) {
          clearTimeout(timer)
          return resolve({ ok: false, error: `turn failed: ${failed[1] ?? failed[2]}` })
        }
      }
    })
  })
  await sleep(2000)
  sentAt = Date.now()
  const sent = cli(side, ['bridge', 'send', row.node, thread, PROMPT], { timeoutMs: 60_000 })
  const result = sent.ok ? await outcome : { ok: false, error: `send: ${sent.error}` }
  watch.kill()
  return { ...result, ms: Date.now() - sentAt, thread }
}
function findThreadId(docs) {
  for (const doc of docs) {
    const value = doc?.result ?? doc
    const id = value?.thread?.id ?? value?.threadId ?? value?.id
    if (typeof id === 'string' && !id.startsWith('rpc_')) return id
  }
  return undefined
}

async function restartHelper(side, peer, way) {
  const killed = sh(side, side.remote ? "pkill -f 'net-helper/mousse-helper --state'" : "pkill -f 'mousse-helper --state'")
  if (killed.code !== 0) return { ok: false, error: 'no helper process to stop' }
  await sleep(500)
  return waitOnline(side, peer, way, 90_000)
}

// ---------------------------------------------------------------------------------------------------------------
// The run

async function main() {
  const info = { a: status(SIDES.a), b: status(SIDES.b) }
  SIDES.a.identity = info.a.identity
  SIDES.b.identity = info.b.identity
  process.stdout.write(`A ${info.a.identity.slice(0, 8)} · B ${info.b.identity.slice(0, 8)} (${PEER}) · ways ${WAYS.join(',')} · dirs ${DIRS.join(',')}\n`)
  const saved = {
    a: devices(SIDES.a).map((row) => ({ node: row.node, addresses: row.addresses ?? [] })),
    b: devices(SIDES.b).map((row) => ({ node: row.node, addresses: row.addresses ?? [] })),
    tailnet: { a: info.a.reach?.tailnet === true, b: info.b.reach?.tailnet === true }
  }
  try {
    for (const dir of DIRS) {
      const from = dir === 'ab' ? SIDES.a : SIDES.b
      const to = other(from)
      for (const way of WAYS) await runWay(way, dir, from, to)
    }
  } finally {
    restore(saved)
    // Leave the two paired both ways over the way named (`--leave lan`), as people use them.
    if (opt('leave')) {
      await unpair(SIDES.a, SIDES.b)
      record(opt('leave'), 'ab', 'leave', await pair(SIDES.a, SIDES.b, opt('leave')))
    }
    if (opt('json')) writeFileSync(opt('json'), `${JSON.stringify(results, null, 2)}\n`)
  }
  const failed = results.filter((entry) => !entry.ok && !entry.skip).length
  process.stdout.write(`${results.length} steps, ${failed} failed\n`)
  process.exit(failed ? 1 : 0)
}

/** Ends every pairing `from` has with `to`, on both computers (`net-engine remove`). */
async function unpair(from, to) {
  for (const side of [from, to]) {
    const peer = other(side)
    for (const row of devices(side).filter((item) => peer.identity.startsWith(item.shortId) && item.state !== 'removed'))
      cli(side, ['net-engine', 'remove', row.node], { timeoutMs: 60_000 })
  }
  await sleep(1000)
}

/** The switch a way needs on the computer that is reached (`routes`), and whether it was off before. */
function needReach(side, way) {
  const reach = status(side).reach ?? {}
  if (way === 'tailnet' && !reach.tailnet) {
    cli(side, ['net-engine', 'routes', '--tailnet', 'on'])
    return true
  }
  return false
}

async function runWay(way, dir, from, to) {
  // A fresh pairing per way. The host lets the joiner in over the invite's way alone, so a connection that comes up
  // came over that way (the row's route says which), and nothing of an earlier way carries it.
  await unpair(from, to)
  needReach(to, way)
  if (way === 'tunnel' && !wayRoutes(status(to)).tunnel.length)
    return record(way, dir, 'pair', { skip: 'the other computer has no tunnel route (turn its tunnel on first)' })
  if (way === 'ssh') {
    const started = Date.now()
    const added = await interactive(from, ['net-engine', 'ssh', 'add', opt(dir === 'ab' ? 'ssh-target' : 'ssh-target-back', dir === 'ab' ? PEER : ''), ...(opt(dir === 'ab' ? 'ssh-profile' : 'ssh-profile-back') ? ['--profile', opt(dir === 'ab' ? 'ssh-profile' : 'ssh-profile-back')] : [])], [
      [/Trust this key\? \[y\/N\]/, 'y\r'],
      [/Which one\? /, '1\r']
    ], 180_000)
    if (!record(way, dir, 'pair', added.code === 0 ? { ok: true, ms: Date.now() - started } : { ok: false, ms: Date.now() - started, error: lastLine(added.out) }).ok) return
  } else {
    const paired = await pair(from, to, way === 'invite' ? opt('invite-way', 'lan') : way)
    if (!record(way, dir, 'pair', paired).ok) return
  }
  const want = way === 'invite' ? undefined : way
  if (STEPS.has('connect') && !record(way, dir, 'connect', await waitOnline(from, to, want)).ok) return
  if (STEPS.has('threads')) record(way, dir, 'threads', await threads(from, rowFor(from, to)))
  if (STEPS.has('send')) record(way, dir, 'send', await send(from, rowFor(from, to)))
  if (STEPS.has('restart')) record(way, dir, 'restart', await restartHelper(from, to, want))
  if (STEPS.has('remove')) {
    const row = rowFor(from, to)
    const started = Date.now()
    const removed = cli(from, ['net-engine', 'remove', row.node], { timeoutMs: 60_000 })
    // The other computer drops its row, or keeps one that says this one removed its access.
    let left = []
    for (let i = 0; i < 15; i++) {
      await sleep(1000)
      left = devices(to).filter((item) => from.identity.startsWith(item.shortId) && item.state !== 'removed' && !item.notAccepted)
      if (!left.length) break
    }
    record(way, dir, 'remove', !removed.ok
      ? { ok: false, error: removed.error }
      : left.length ? { ok: false, ms: Date.now() - started, error: `the other computer still lists this one after 15 s (${left.map((item) => `${item.state}${item.direction ? ` ${item.direction}` : ''}`).join(',')})` } : { ok: true, ms: Date.now() - started })
  }
}

function restore(saved) {
  for (const key of ['a', 'b']) {
    const side = SIDES[key]
    for (const row of saved[key]) if (row.addresses.length) cli(side, ['net-engine', 'addresses', row.node, ...row.addresses])
    cli(side, ['net-engine', 'routes', '--tailnet', saved.tailnet[key] ? 'on' : 'off'])
  }
}

function readHeader() {
  const text = readFileSync(new URL(import.meta.url), 'utf8')
  return text.slice(text.indexOf('/**') + 4, text.indexOf(' */')).replace(/^ \* ?/gm, '')
}

main().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`)
  process.exit(2)
})

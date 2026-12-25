#!/usr/bin/env node
/**
 * Cross-device end-to-end checks in Docker (#2287, stage 5). Opt in: only a person or an agent runs it.
 *
 *   node scripts/xdev-e2e.mjs [--build [--engine <dir>]] [--only <check>[,<check>]] [--list] [--keep] [--json <file>]
 *   node scripts/xdev-e2e.mjs --down
 *
 * Starts three Mousse computers (`pc`, `laptop`, `third`), a fourth (`old`) and a local relay
 * (scripts/xdev-e2e/compose.yml). Each computer is one Mousse service run from this checkout's CLI build, with a
 * network helper built from the mousse-net commit the checkout pins, and a fake model server (Local models), so turns
 * run with no sign-in. `pc` and `laptop` share a direct "LAN"; `third` reaches the others only through the relay.
 * Once the images are built nothing touches a real account, the internet or Cloudflare.
 *
 * The computers pair through their services as windows pair them (invite, join, Yes, Allow the relay). Each check then
 * drives a computer through its own service connection (`xdev` in the container, scripts/xdev-e2e/driver.ts), injects
 * a fault (`tc netem` delay and loss, `docker network disconnect`, `docker pause`, a container restart, fewer stream
 * slots through `MOUSSE_NET_ENGINE_*_STREAMS_PER_CONNECTION`, a helper that speaks an older protocol) and checks the
 * exact error kind and how long it took. It prints one line per check: PASS, FAIL or SKIP, the time, what it saw.
 *
 * --build   build the images again (the first run builds them; later runs reuse them, so rebuild after a change)
 * --engine  with --build: build the helper and the relay from the committed HEAD of this local mousse-net checkout
 *           instead of the pinned commit, to check an engine change before it is pinned
 * --only    run only these checks (`--list` names them)
 * --keep    leave everything running afterwards (`docker exec -it xdev-e2e-pc-1 bash`, then `xdev call <method>`)
 * --json    also write every result to this file
 * --down    remove the containers, networks, volumes and images this script made, and exit
 *
 * Needs Docker with Linux containers, and about 12 GB of disk for the images and the build cache.
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const here = join(root, 'scripts', 'xdev-e2e')
export const PROJECT = 'xdev-e2e'
const COMPOSE = ['compose', '-p', PROJECT, '-f', join(here, 'compose.yml')]
const IMAGES = ['xdev-e2e-app:current', 'xdev-e2e-net:latest']
/** The computers, and the ones that pair with each (the first of a pair invites, the second joins). */
export const COMPUTERS = ['pc', 'laptop', 'third', 'old']
const PAIRS = [
  ['pc', 'laptop'],
  ['pc', 'third'],
  ['laptop', 'third'],
  ['pc', 'old']
]
/** The helper the `old` computer is re-created with: today's commit speaking a protocol minor two lower. */
export const OLD_HELPER = '/opt/mousse/native/net-helper/old/mousse-helper'

// ---------------------------------------------------------------------------------------------------------------
// Docker

/** Environment for compose: the slot counts and the `old` computer's helper (the checks re-create with others). */
export const composeEnv = { XDEV_APP_STREAMS: '', XDEV_BOT_STREAMS: '', XDEV_OLD_HELPER: '' }

export function docker(argv, { input, allowFail = false, quiet = true, timeoutMs = 600_000 } = {}) {
  const run = spawnSync('docker', argv, {
    input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
    stdio: quiet ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'inherit', 'inherit'],
    env: { ...process.env, ...composeEnv }
  })
  if (run.status !== 0 && !allowFail)
    throw new Error(
      `docker ${argv.join(' ')} failed (${run.status ?? run.error?.message}): ${(run.stderr || run.stdout || '').trim().slice(-2000)}`
    )
  return { ok: run.status === 0, out: (run.stdout ?? '').trim(), err: (run.stderr ?? '').trim() }
}

export const compose = (argv, options) => docker([...COMPOSE, ...argv], options)
export const container = (name) => `${PROJECT}-${name}-1`
export const network = (name) => `${PROJECT}_${name}`
/** A shell command in a computer's container, as root. */
export const sh = (name, command, options) => docker(['exec', container(name), 'sh', '-c', command], options)

/**
 * Builds the images: the helper and the relay from the pinned mousse-net commit, or with `engineDir` from that local
 * checkout's committed HEAD (exported with `git archive`, so its build output and uncommitted files stay out).
 */
function buildImage(engineDir) {
  let engine = readFileSync(join(root, 'native', 'net-helper', 'ENGINE_COMMIT'), 'utf8').trim()
  let source
  if (engineDir) {
    const git = (argv) => {
      const run = spawnSync('git', ['-C', resolve(engineDir), ...argv], { encoding: 'utf8' })
      if (run.status !== 0) throw new Error(`git ${argv.join(' ')} in ${engineDir} failed: ${(run.stderr || '').trim()}`)
      return run.stdout.trim()
    }
    engine = git(['rev-parse', 'HEAD'])
    source = mkdtempSync(join(tmpdir(), 'xdev-engine-'))
    git(['archive', '--format=tar', '-o', join(source, 'engine.tar'), 'HEAD'])
    const tar = spawnSync('tar', ['-xf', 'engine.tar'], { cwd: source })
    if (tar.status !== 0) throw new Error(`could not unpack the engine from ${engineDir}`)
    rmSync(join(source, 'engine.tar'))
  }
  console.log(`building the images from ${root} (mousse-net ${engine.slice(0, 9)}${engineDir ? ` from ${engineDir}` : ''})`)
  const common = ['-f', join(here, 'Dockerfile'), '--build-arg', `ENGINE_COMMIT=${engine}`]
  if (source) common.push('--build-context', `engine=${source}`)
  try {
    docker(['build', '--target', 'net', '-t', 'xdev-e2e-net:latest', ...common, root], { quiet: false, timeoutMs: 3 * 3600_000 })
    docker(['build', '-t', 'xdev-e2e-app:current', ...common, root], { quiet: false, timeoutMs: 3 * 3600_000 })
  } finally {
    if (source) rmSync(source, { recursive: true, force: true })
  }
}

/** Removes what this script made: its containers, networks and volumes, and with `images` its images too. */
export function down(images) {
  compose(['down', '--volumes', '--remove-orphans', '--timeout', '5'], { allowFail: true })
  if (images) for (const tag of IMAGES) docker(['image', 'rm', '-f', tag], { allowFail: true })
}

// ---------------------------------------------------------------------------------------------------------------
// A computer's service connection, through `xdev session` in its container

export class Session {
  constructor(name) {
    this.name = name
    this.next = 1
    this.waiting = new Map()
    this.events = []
    this.listeners = new Set()
  }

  async open() {
    this.child = spawn('docker', ['exec', '-i', container(this.name), 'xdev', 'session'], { stdio: ['pipe', 'pipe', 'pipe'] })
    this.child.stderr.on('data', () => undefined)
    this.child.stdin.on('error', () => undefined)
    const lines = createInterface({ input: this.child.stdout })
    const ready = new Promise((resolveReady, rejectReady) => {
      this.child.once('exit', (code) => rejectReady(new Error(`${this.name}: xdev session ended (${code})`)))
      lines.on('line', (text) => {
        let line
        try {
          line = JSON.parse(text)
        } catch {
          return
        }
        if (line.ready) return resolveReady()
        if (line.event) {
          this.events.push({ at: Date.now(), event: line.event })
          for (const listener of this.listeners) listener(line.event)
          return
        }
        const waiter = this.waiting.get(line.id)
        if (waiter) {
          this.waiting.delete(line.id)
          waiter(line)
        }
      })
    })
    this.child.once('exit', () => {
      for (const [id, waiter] of this.waiting) waiter({ id, ok: false, code: 'xdev_session_ended', ms: 0 })
      this.waiting.clear()
    })
    await ready
    return this
  }

  /** One call: `{ok, ms, result}` or `{ok: false, ms, code, message, data}`. Never throws. */
  call(method, params, { timeoutMs = 120_000, cli = false } = {}) {
    const id = this.next++
    return new Promise((resolveCall) => {
      if (!this.child || this.child.exitCode !== null) return resolveCall({ id, ok: false, code: 'xdev_session_ended', ms: 0 })
      this.waiting.set(id, resolveCall)
      this.child.stdin.write(`${JSON.stringify({ id, method, params, timeoutMs, cli })}\n`)
    })
  }

  /** The result of a call that must work. */
  async must(method, params, options) {
    const answer = await this.call(method, params, options)
    if (!answer.ok) throw new Error(`${this.name} ${method}: ${answer.code} ${answer.message}`)
    return answer.result
  }

  /** Every service event from now on reaches `listeners` and `events`. */
  async subscribe() {
    const id = this.next++
    const answer = await new Promise((resolveCall) => {
      this.waiting.set(id, resolveCall)
      this.child.stdin.write(`${JSON.stringify({ id, op: 'subscribe' })}\n`)
    })
    if (!answer.ok) throw new Error(`${this.name} subscribe: ${answer.message}`)
  }

  close() {
    this.child?.stdin.end()
    this.child?.kill()
  }
}

/** Each computer's open session; `connect` replaces one after a restart. */
export const sessions = {}

export async function connect(name, timeoutMs = 120_000) {
  sessions[name]?.close()
  const deadline = Date.now() + timeoutMs
  let last = 'no answer'
  for (;;) {
    let session
    try {
      session = await new Session(name).open()
      const status = await session.call('netEngine.status', undefined, { timeoutMs: 10_000 })
      if (status.ok) {
        sessions[name] = session
        return session
      }
      last = `${status.code} ${status.message ?? ''}`
    } catch (error) {
      last = String(error?.message ?? error)
    }
    session?.close()
    if (Date.now() > deadline) throw new Error(`${name}: its Mousse service did not answer in ${timeoutMs} ms (${last})`)
    await sleep(1000)
  }
}

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** Polls `check` (sync or async; truthy when done) every `every` ms. Resolves with its value and the time it took. */
export async function until(check, timeoutMs, every = 100) {
  const started = Date.now()
  for (;;) {
    let value
    try {
      value = await check()
    } catch {
      value = undefined
    }
    if (value) return { value, ms: Date.now() - started }
    if (Date.now() - started > timeoutMs) return { value: undefined, ms: Date.now() - started, timedOut: true }
    await sleep(every)
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Pairing, as windows pair

/**
 * While setup runs, says Yes to every computer asking to join, Allow to every relay offered and Use to every address
 * offered, on every computer, as their windows would.
 */
function startTapping() {
  const done = new Set()
  let stopped = false
  const loop = async (name) => {
    while (!stopped) {
      const session = sessions[name]
      const answer = await session?.call('netEngine.status', undefined, { timeoutMs: 10_000 })
      if (answer?.ok) {
        const status = answer.result
        const taps = [
          ...(status.approvals ?? []).map((approval) => ['netEngine.approve', { request: approval.request, yes: true, whose: 'me' }]),
          ...(status.devices ?? []).flatMap((device) =>
            (device.relay?.offered ?? []).map((destination) => ['netEngine.relay.allow', { node: device.node, destination }])
          ),
          ...(status.devices ?? [])
            .filter((device) => device.offered?.length)
            .map((device) => ['netEngine.address.use', { node: device.node, _key: device.offered.join(' ') }])
        ]
        for (const [method, params] of taps) {
          const key = `${name} ${method} ${JSON.stringify(params)}`
          if (done.has(key)) continue
          done.add(key)
          const { _key, ...sent } = params
          void session.call(method, sent).then((result) => {
            if (!result.ok) done.delete(key)
          })
        }
      }
      await sleep(250)
    }
  }
  for (const name of COMPUTERS) void loop(name)
  return () => {
    stopped = true
  }
}

/** Each computer's local id for each other computer, by name, from its Devices list. */
export const ids = {}

export async function readIds() {
  for (const name of COMPUTERS) {
    const status = await sessions[name].must('netEngine.status')
    ids[name] = Object.fromEntries((status.devices ?? []).map((device) => [device.name, device.node]))
  }
  return ids
}

/** The status kind `from` holds for `to` (`online`, `connecting`, `offline`, `update`, `denied`), from `bridge.nodes`. */
export async function kindOf(from, to) {
  const answer = await sessions[from].call('bridge.nodes', undefined, { timeoutMs: 10_000 })
  if (!answer.ok) return undefined
  const row = (answer.result?.nodes ?? []).find((node) => node.node === ids[from]?.[to] || node.name === to)
  return row?.computerStatus?.kind
}

/** One result per pairing, reported with the checks: a pairing that never comes online both ways is a finding too. */
export const pairings = []

async function pair(owner, caller) {
  // Every invitation names the way its device may come in over: third reaches the others only through the relay once
  // it leaves the LAN, the rest share the LAN.
  const invite = await sessions[owner].must('netEngine.invite', { way: caller === 'third' ? 'relay' : 'lan' })
  const joined = await sessions[caller].call('netEngine.join', { ticket: invite.uri }, { timeoutMs: 120_000 })
  if (!joined.ok) throw new Error(`${caller} could not join ${owner}: ${joined.code} ${joined.message}`)
  await readIds()
  await sessions[caller].must('people.place', { device: ids[caller][owner], whose: 'me' })
  const both = await until(async () => (await kindOf(owner, caller)) === 'online' && (await kindOf(caller, owner)) === 'online', 60_000, 250)
  const id = `pair-${owner}-${caller}`
  const title = `${caller} joins ${owner}: both hold the other as online`
  if (both.timedOut) {
    const detail = `${owner} holds ${caller} as ${await kindOf(owner, caller)}, ${caller} holds ${owner} as ${await kindOf(caller, owner)}, 60 s after the join`
    pairings.push({ id, title, ms: joined.ms + both.ms, result: 'FAIL', detail })
    console.log(`FAIL ${id}: ${detail}`)
    return
  }
  pairings.push({ id, title, ms: joined.ms + both.ms, result: 'PASS', detail: `join ${joined.ms} ms, online both ways ${both.ms} ms later` })
  console.log(`paired ${owner} and ${caller} in ${joined.ms + both.ms} ms`)
}

async function setUp() {
  compose(['up', '-d', '--wait-timeout', '120'], { quiet: false })
  // third pairs at "home", on the LAN, then leaves it: from then on it reaches the others only through the relay.
  docker(['network', 'connect', network('lan'), container('third')], { allowFail: true })
  for (const name of COMPUTERS) await connect(name)
  for (const name of COMPUTERS) await sessions[name].must('netEngine.enable', undefined, { timeoutMs: 60_000 })
  for (const name of COMPUTERS) {
    const up = await until(async () => {
      const status = await sessions[name].must('netEngine.status')
      return status.helper?.state === 'running' && status.identity
    }, 60_000, 250)
    if (up.timedOut) throw new Error(`${name}: its network helper did not start`)
  }
  // A running relay reads new enrollment codes on its next poll of its state, or at once on SIGHUP.
  const links = ['pc', 'laptop', 'third'].map(
    (name) => [name, docker(['exec', container('relay'), 'mousse-relay', '--state', '/data/relay', 'enroll']).out.split('\n').pop()]
  )
  docker(['kill', '--signal', 'HUP', container('relay')])
  for (const [name, link] of links) {
    const enrolled = await until(async () => (await sessions[name].call('netEngine.relay.enroll', { link }, { timeoutMs: 60_000 })).ok, 30_000, 1000)
    if (enrolled.timedOut) throw new Error(`${name} could not enroll with the relay`)
  }
  const stopTapping = startTapping()
  try {
    for (const [owner, caller] of PAIRS) await pair(owner, caller)
  } finally {
    stopTapping()
  }
  docker(['network', 'disconnect', network('lan'), container('third')])
  await readIds()
  // third comes back to pc and laptop through the relay alone.
  for (const name of ['pc', 'laptop']) {
    const back = await until(async () => {
      const row = (await sessions[name].must('netEngine.status')).devices.find((device) => device.name === 'third')
      return row?.online && row.route === 'relay' && (await kindOf(name, 'third')) === 'online'
    }, 60_000, 250)
    const id = `relay-${name}-third`
    const title = `third leaves the LAN: ${name} reaches it through the relay`
    if (back.timedOut && name === 'pc') throw new Error('third did not come back to pc through the relay')
    pairings.push({ id, title, ms: back.ms, result: back.timedOut ? 'FAIL' : 'PASS', detail: back.timedOut ? `${name} holds third as ${await kindOf(name, 'third')} after 60 s` : `back in ${back.ms} ms` })
    console.log(`${back.timedOut ? 'FAIL' : 'PASS'} ${id} (${back.ms} ms)`)
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Running the checks

const args = process.argv.slice(2)
const has = (name) => args.includes(name)
const flag = (name) => {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : undefined
}

async function main() {
  if (has('--down')) {
    down(true)
    console.log('removed the xdev-e2e containers, networks, volumes and images')
    return
  }
  const { CHECKS, prepare } = await import(pathToFileURL(join(here, 'checks.mjs')).href)
  if (has('--list')) {
    for (const check of CHECKS) console.log(`${check.id.padEnd(26)} ${check.title}`)
    return
  }
  const only = flag('--only')?.split(',').map((name) => name.trim()).filter(Boolean)
  const unknown = only?.filter((id) => !CHECKS.some((check) => check.id === id)) ?? []
  if (unknown.length) throw new Error(`no such check: ${unknown.join(', ')} (--list names them)`)
  if (docker(['version'], { allowFail: true }).ok === false) throw new Error('Docker does not answer: start it first')
  const engineDir = flag('--engine')
  if (engineDir && !has('--build')) throw new Error('--engine needs --build')
  if (has('--build') || !docker(['image', 'inspect', 'xdev-e2e-app:current'], { allowFail: true }).ok) buildImage(engineDir)
  down(false)
  const results = []
  try {
    await setUp()
    results.push(...pairings)
    const ready = Date.now()
    await prepare()
    console.log(`model, repository, project, thread and bots ready in ${Date.now() - ready} ms`)
    for (const check of CHECKS) {
      if (only && !only.includes(check.id)) continue
      const started = Date.now()
      let result
      try {
        result = (await check.run()) ?? { result: 'PASS' }
      } catch (error) {
        result = { result: 'FAIL', detail: String(error?.stack ?? error).split('\n').slice(0, 3).join(' | ') }
      }
      result = { id: check.id, title: check.title, ms: Date.now() - started, ...result }
      results.push(result)
      console.log(`${result.result.padEnd(4)} ${check.id.padEnd(26)} ${String(result.ms).padStart(7)} ms  ${result.detail ?? ''}`)
      if (check.after) await check.after().catch((error) => console.log(`  cleanup after ${check.id}: ${error?.message ?? error}`))
    }
  } finally {
    for (const session of Object.values(sessions)) session.close()
    if (!has('--keep')) down(false)
  }
  const json = flag('--json')
  if (json) writeFileSync(json, `${JSON.stringify(results, null, 2)}\n`)
  const failed = results.filter((result) => result.result === 'FAIL').length
  console.log(`${results.length} checks: ${results.filter((r) => r.result === 'PASS').length} passed, ${failed} failed, ${results.filter((r) => r.result === 'SKIP').length} skipped`)
  process.exitCode = failed ? 1 : 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(error?.stack ?? error)
    for (const session of Object.values(sessions)) session.close()
    if (!has('--keep')) down(false)
    process.exit(1)
  })

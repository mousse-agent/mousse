// A load run: one private server on four cores, thousands of native clients, and no app. It makes the Groups, starts
// both, waits while the clients send and listen, and then judges what they wrote down (measure.mjs) and what the server
// has in its files (record.mjs).
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { needSpace, preparedBuilds, revision, root, withBuilds } from './builds.mjs'
import { Failed, Missing, own, plainEnv, run as call, sleep, until, within } from './lib.mjs'
import { allowed, computer, coresHere, cpuList, hardOpenFiles, inMemory, shareCores, used, Watch } from './machine.mjs'
import { allMessages, behind, figuresOf, partsOf, SIZES, strayWords, targetsOf, tooSlow, wrongCopies, wrongParts, wrongRows, wrongTimes } from './measure.mjs'
import { readRecord } from './record.mjs'
import { openRun } from './report.mjs'
import { Server } from './server.mjs'
import { session } from './session.mjs'

const GiB = 2 ** 30
const ADDRESSES = 8 * GiB

/** What can be broken on purpose, to see that the run notices. */
export const FAULTS = {
  stalls: { what: 'the server stands still for 0.6 s of every 2 s beside the busy Group' },
  stray: { what: "a message with the quiet Group's words is written in another Group" }
}

/** Starts a program with only these cores and limits. */
const limited = (cores, ...limits) => ['/usr/bin/taskset', '-c', cpuList(cores), '/usr/bin/prlimit', ...limits, '--']

/** The program with all clients in it (load-client/). It says where it is, a line each, and ends at the first thing that is wrong. */
export class Clients {
  constructor(command, { log }) {
    this.said = ''
    this.problem = ''
    const [program, ...args] = command
    this.process = own(program, args, { env: plainEnv() })
    this.process.child.stdout.on('data', (data) => (log(String(data)), (this.said += data)))
    this.process.child.stderr.on('data', (data) => (log(String(data)), (this.problem += data)))
    this.process.ended.then(() => (this.closed = true))
  }

  /** Waits until it has said `line`. */
  reached(line, ms) {
    // Often, because the parts of the run are told apart by these lines.
    return until(`the clients say "${line}"`, ms, () => {
      if (this.said.split('\n').includes(line)) return true
      if (this.closed) throw new Failed(/^PROBLEM (.+)/m.exec(this.problem)?.[1] ?? `the clients ended early: ${this.problem.trim().split('\n').at(-1) || 'without a word'}`)
    }, 20)
  }

  stop() {
    return this.process.stop()
  }
}

/**
 * Lets the server stand still in the middle of every two of the next `seconds`, and never before or after them. It never
 * stays stopped.
 */
async function stall(server, seconds) {
  const { child } = server.process
  const from = performance.now()
  for (let at = 0; at + 2 <= seconds; at += 2) {
    await sleep(Math.max(0, from + at * 1000 + 700 - performance.now()))
    try {
      child.kill('SIGSTOP')
      await sleep(600)
    } finally {
      child.kill('SIGCONT')
    }
  }
}

/**
 * Ends the run when the server's program ends before the bench asks it to, also when nobody needs it any more. Gives the
 * function that asks: it stops the server, which then has to end by that and nothing else.
 */
export function watchOver(server, ending) {
  const { child, ended } = server.process
  const how = () => child.signalCode ?? `status ${child.exitCode}`
  let asked = false
  ended.then(() => asked || ending.abort(new Failed(`the server ended by itself (${how()})`)))
  return async () => {
    // One that has just ended is told apart below, by how it ended.
    asked = true
    await server.stop()
    if (child.signalCode !== 'SIGTERM') throw new Failed(`the server did not end because it was asked to, but by itself or by force (${how()})`)
  }
}

export function runLoad({ smoke = false, fault }) {
  if (fault !== undefined && !Object.hasOwn(FAULTS, fault)) throw new Missing(`--fault takes ${Object.keys(FAULTS).join(' or ')} under load`)
  // From before the builds are checked until everything that uses them is gone.
  return withBuilds('use', () => bench({ size: smoke ? 'smoke' : 'full', fault }))
}

const count = (n) => n.toLocaleString('en-US')

/** The report in a few lines, for whoever ran it. */
export function loadSummary({ result, problem, seconds, messages, copies, size, figures, targets }) {
  const lines = [result === 'passed' ? `PASSED in ${seconds} s: ${count(copies)} copies of ${count(messages)} messages, each once, in order and in its Group` : `${result.toUpperCase()}: ${problem}`]
  if (figures) {
    const line = (name, { toLast, everyoneInTime }) => `  ${name.padEnd(28)} p95 ${toLast.p95} ms, slowest ${toLast.max} ms, ${everyoneInTime} of 100 within 300 ms`
    lines.push('Until everyone had a message:', line('busy Group', figures.busy), ...Object.entries(figures.quiet).map(([when, one]) => line(`quiet Group, ${when}`, one)), line('other Groups', figures.others))
  }
  for (const { target, result } of targets ?? []) if (result !== 'not established') lines.push(`${result.toUpperCase()}: ${target}.`)
  const open = (targets ?? []).filter(({ result }) => result === 'not established')
  if (size === 'smoke') lines.push('This was a small trial. It establishes none of the targets of the plan.')
  else if (open.length) lines.push('NOT ESTABLISHED by this run ("targets" in the report says why):', ...open.map(({ target }) => `  ${target}`))
  return lines
}

async function bench({ size, fault }) {
  const plan = SIZES[size]
  const needs = preparedBuilds(['server', 'load'])
  for (const file of ['openssl', 'setpriv', 'taskset', 'prlimit'].map((name) => `/usr/bin/${name}`)) if (!existsSync(file)) throw new Missing(`${file} was not found`)
  for (const [path, gigabytes] of [[tmpdir(), 8], [root, 20]]) needSpace(path, gigabytes)
  const cores = shareCores(coresHere(), { fewer: size === 'smoke' })
  // A connection each, and some for files and senders.
  const files = plan.groups * plan.people + 2000
  if (hardOpenFiles() < files) throw new Missing(`a program may have only ${hardOpenFiles()} files open here, and a load run needs ${files}`)

  const tested = { bench: await revision(root), ...needs.builds }
  const { id, out, folder, ending, report, say, place, logTo, step, close } = openRun()
  Object.assign(report, {
    server: 'private', scenario: 'load', size, fault: fault ?? null, plan, messages: allMessages(plan), copies: allMessages(plan) * plan.people, tested,
    people: 'native clients in one program, no app',
    computer: { ...computer(), filesInMemory: inMemory(folder), cores: Object.fromEntries(Object.entries(cores).map(([name, some]) => [name, some.map(({ cpu }) => cpu)])) },
    phases: null, figures: null, resources: null, targets: null
  })
  say(`Groups bench ${id}, load${size === 'smoke' ? ', a small trial' : ''}${fault ? `, with a fault: ${FAULTS[fault].what}` : ''}`)

  const server = new Server({ binary: needs.server, folder: place('server'), log: logTo('server'), limits: limited(cores.server, `--as=${ADDRESSES}`, `--nofile=${files}`) })
  const list = join(place('clients'), 'groups')
  const options = (values) => Object.entries(values).flatMap(([name, value]) => [`--${name}`, String(value)])
  let clients, watch, groups, stopServer

  async function whole() {
    await step(`${plan.groups} Groups of ${plan.people} are made, one with ${count(plan.history)} signed messages`, 'server files', async () => {
      await server.prepare()
      await call(needs.load, ['make', ...options({ data: server.data, list, run: id, groups: plan.groups, people: plan.people, history: plan.history })], { env: plainEnv(), timeout: 300_000 })
      groups = readFileSync(list, 'utf8').trim().split('\n').map((line) => line.split(' '))
    })
    await step(`The server starts on ${cores.server.length} cores with 8 GiB of addresses`, 'bench', async () => {
      await server.start()
      stopServer = watchOver(server, ending)
      const { cpus, addressBytes } = allowed(server.process.child.pid)
      if (cpus.join() !== cpuList(cores.server) || addressBytes !== ADDRESSES) throw new Failed('the server did not get the limits it should have')
    })
    await step(`${count(plan.groups * plan.people)} members connect, and one is refused in a Group that is not its own`, 'native clients', async () => {
      const at = { ca: join(folder, 'clients/ca.der'), leaf: server.file('leaf.der') }
      writeFileSync(at.ca, server.ca)
      const sizes = Object.fromEntries(['people', 'alone', 'together', 'rate'].map((name) => [name, plan[name]]))
      clients = new Clients([...limited(cores.clients, `--nofile=${files}`), needs.load, 'run', ...options({ list, out, run: id, address: server.address, 'server-key': server.key, ...at, ...sizes, 'quiet-cpus': cpuList(cores.quiet), ...(fault === 'stray' && { stray: strayWords(id) }) })], { log: logTo('clients') })
      watch = new Watch({ pids: { server: server.process.child.pid, clients: clients.process.child.pid }, server: cores.server })
      await clients.reached('phase before', 180_000)
    })
    const phase = (name, next, seconds) => ((watch.phase = name), clients.reached(next, seconds * 1000 + 60_000))
    await step(`The quiet Group alone, for ${plan.alone} s`, 'native clients', () => phase('before', 'phase together', plan.alone))
    await step(`The quiet Group beside the busy one with ${plan.rate} messages a second, for ${plan.together} s`, 'native clients', async () => {
      const ticking = setInterval(() => say(`       ${Math.round(watch.samples.filter((one) => one.phase === 'together').length * 2 / 60)} of ${plan.together / 60} minutes`), 5 * 60_000)
      const stalling = fault === 'stalls' ? stall(server, plan.together) : undefined
      try {
        await Promise.all([phase('together', 'phase after', plan.together), stalling])
      } finally {
        clearInterval(ticking)
      }
    })
    await step(`The quiet Group alone again, for ${plan.alone} s`, 'native clients', () => phase('after', 'phase others', plan.alone))
    await step('Every other Group gets a message, and every copy has arrived once, in order', 'native clients', async () => {
      await phase('others', 'written', 60)
      watch.stop()
      if ((await within(clients.process.ended.then(() => clients.process.child.exitCode), 30_000)) !== 0) throw new Failed('the clients did not end as they should')
    })
    const read = (name) => readFileSync(join(out, name + '.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    const run = { plan, messages: read('messages'), listeners: read('listeners'), rejoins: read('rejoins'), phases: read('phases') }
    const must = (problems) => {
      if (problems.length) throw new Failed(problems.join('; '))
    }
    await step('Every client has every message of its Group and nothing else', 'native clients', () => must(wrongCopies(run)))
    await step("Every message was due when the plan says, and every time is possible", 'native clients', () => must([...wrongTimes(run), ...wrongParts(run)]))
    const [{ planned: first }] = partsOf(run)
    report.phases = partsOf(run).map(({ name, planned, began }) => ({ name, plannedSecond: (planned - first) / 1e6, lateMs: (began - planned) / 1000, readings: watch.samples.filter((one) => one.phase === name).length }))
    await step('The server stops, and its files hold the same messages', 'server record', async () => {
      await stopServer()
      for (const [group, [name, channel]] of groups.entries()) {
        // Reading is one long piece of work: this lets Ctrl+C in between.
        await sleep(0)
        must(wrongRows({ plan, run: id, group, rows: readRecord(server.data, name, channel, [channel]), messages: run.messages }))
      }
    })
    report.figures = figuresOf(run)
    const problems = { behind: behind(run), slow: tooSlow(report.figures) }
    report.targets = targetsOf({ plan, figures: report.figures, problems })
    await step(`The clients kept their schedule, and 95 of 100 messages reached everyone within 300 ms`, 'native clients', () => must([...problems.slow, ...problems.behind]))
  }

  const { error, trouble } = await session({
    ending,
    work: whole,
    longest: (plan.alone * 2 + plan.together + 15 * 60) * 1000,
    cleanUp: { 'the clients': () => clients?.stop(), 'the server': () => server.stop(), 'the readings': () => watch?.stop() }
  })
  if (watch) {
    report.resources = used(watch.samples, 'together')
    writeFileSync(join(out, 'resources.jsonl'), watch.samples.map((one) => JSON.stringify(one) + '\n').join(''))
  }
  return close({ error, trouble, fault: FAULTS[fault]?.what, summary: loadSummary })
}

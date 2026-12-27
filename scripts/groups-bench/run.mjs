// One run from start to end: checks what it needs, starts everything for itself alone, runs the scenario, takes
// everything down again and writes the report.
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { needSpace, preparedBuilds, revision, root, withBuilds, work } from './builds.mjs'
import { Desktop } from './desktop.mjs'
import { checkCancelled, Failed, Missing, plainEnv, run as call } from './lib.mjs'
import { ManagedServer } from './managed.mjs'
import { findSdk, Phone } from './phone.mjs'
import { Plus } from './plus.mjs'
import { readRecord } from './record.mjs'
import { Relay } from './relay.mjs'
import { conversation, FAULTS } from './scenario.mjs'
import { interruptedSends, lostSends } from './sends.mjs'
import { Server } from './server.mjs'
import { outcome, session } from './session.mjs'
import { managedGroup, privateGroup } from './setup.mjs'

/** A run that takes longer than this has hung somewhere no step noticed. */
const LONGEST = 12 * 60_000

/** A log without folders of this computer, keys or other long secrets, and without the emulator's boot settings. */
export function redact(text, folder) {
  return text
    .replaceAll(folder, '<run>')
    .replaceAll(root, '<checkout>')
    .replaceAll(homedir(), '<home>')
    .replace(/^.*androidboot\..*\n?/gm, '')
    .replace(/[0-9a-f]{40,}|[\w+/]{60,}={0,2}/gi, '<long value>')
}

async function prerequisites({ avd, managed }) {
  const builds = preparedBuilds({ managed })
  const sdk = findSdk()
  for (const file of ['/dev/kvm', '/usr/bin/openssl', '/usr/bin/setpriv']) if (!existsSync(file)) throw new Missing(`${file} was not found`)
  // For the run's folder, and for the emulator's throwaway layer beside its AVD.
  for (const [path, gigabytes] of [[tmpdir(), 8], [homedir(), 20], [root, 20]]) needSpace(path, gigabytes)
  // Older ones may not know the settings that keep the run's own adb server to its one emulator.
  const adb = /^Version (\d+)/m.exec(await call(join(sdk, 'platform-tools/adb'), ['version'], { env: plainEnv() }))?.[1]
  if (!(adb >= 37)) throw new Missing(`Android platform tools 37 or newer are needed, not ${adb ?? 'an unknown version'}`)
  const avds = (await call(join(sdk, 'emulator/emulator'), ['-list-avds'], { env: { ...plainEnv(), HOME: homedir() } })).split('\n').filter((line) => /^[\w.-]+$/.test(line))
  if (avd ? !avds.includes(avd) : !avds.length) throw new Missing(avd ? `there is no AVD called ${avd}` : 'there is no Android virtual device (AVD) on this computer')
  return { ...builds, sdk, avd: avd ?? avds[0] }
}

/**
 * `managed`: against the managed server with the Plus stand-in, not a private one. `sends`: with interrupted sends and
 * two Groups, not the conversation.
 */
export function runBench({ fault, avd, managed = false, sends = false }) {
  const possible = Object.keys(FAULTS).filter((name) => FAULTS[name].on.includes(managed ? 'managed' : 'private') && !!FAULTS[name].sends === sends)
  if (fault !== undefined && !possible.includes(fault)) throw new Missing(`--fault takes ${possible.join(' or ')} on a ${managed ? 'managed' : 'private'} server${sends ? ' with --sends' : ''}`)
  // From before the builds are checked until everything that uses them is gone.
  return withBuilds('use', () => bench({ fault, avd, managed, sends }))
}

/** Who was in the run, and with what. A place without an app says so. */
const PEOPLE = {
  private: { Mina: ['desktop app', 'second device: native client, no app'], Jo: ['Android debug app'] },
  managed: { Mina: ['desktop app', 'second device: native client, no app'], Jo: ['native client, no app', 'Android debug app: only signs in and finds the Group'] }
}

/**
 * What passed through which program on the managed server, counted where it arrived and not where it was sent: requests
 * and passes at the Plus stand-in, messages in the server's own files by the key that signed them. A pass counts when it
 * was given. Only a message or a place in the Group shows that the server took one.
 */
export function pathsOf({ plus, record, members }) {
  const count = (names) => Object.fromEntries([...new Set(names)].sort().map((name) => [name, names.filter((one) => one === name).length]))
  return [...plus.endpoints.values()].map(({ name }) => {
    const passes = plus.passes.filter(({ to }) => to === name)
    const keys = new Set(passes.map(({ deviceKey }) => deviceKey))
    return {
      device: name,
      requestsToPlus: count(plus.requests.filter(({ from }) => from === name).map(({ path }) => path)),
      passes: count(passes.map(({ purpose, over }) => `${purpose}, asked for by ${over === 'http' ? 'the app' : 'the bench'}`)),
      serverStartsWithPass: new Set(passes.map(({ boot }) => boot)).size,
      deviceInGroup: members.some((key) => keys.has(key)),
      messagesSigned: record.filter(({ device }) => keys.has(device)).length
    }
  })
}

/** The desktop app has to have used the managed server itself, before and after its restart, and the phone app not at all. */
export function checkPaths(paths) {
  const of = (name) => paths.find(({ device }) => device === name)
  const [desktop, phone] = ['desktop app', 'phone app'].map(of)
  const problems = []
  const byApp = (row) => Object.keys(row?.passes ?? {}).length > 0 && Object.keys(row.passes).every((name) => name.endsWith('by the app'))
  if (!byApp(desktop) || !desktop.passes['initialize, asked for by the app']) problems.push('the desktop app did not make the Group with a pass of its own')
  if (!(desktop?.serverStartsWithPass >= 2)) problems.push('the desktop app got no pass for the second start of the server')
  if (!desktop?.deviceInGroup || !desktop.messagesSigned) problems.push('no message in the server is signed by the key of the desktop app')
  if (!byApp(phone)) problems.push('the phone app asked for no pass itself')
  if (phone?.deviceInGroup || phone?.messagesSigned) problems.push('the phone app was on the managed server, which this bench does not expect')
  if (problems.length) throw new Failed(problems.join('; '))
}

async function bench({ fault, avd, managed, sends }) {
  const kind = managed ? 'managed' : 'private'
  const needs = await prerequisites({ avd, managed })
  const id = randomBytes(3).toString('hex')
  const started = new Date()
  const tested = { bench: await revision(root), ...needs.builds }
  // From here on Ctrl+C ends the run in order, with a report.
  const ending = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => ending.abort(new Failed('interrupted')))
  const out = join(work, 'runs', `${started.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${id}`)
  mkdirSync(out, { recursive: true })
  const folder = mkdtempSync(join(tmpdir(), `groups-bench-${id}-`))
  const place = (name) => (mkdirSync(join(folder, name), { recursive: true, mode: 0o700 }), join(folder, name))
  const logs = { server: '', desktop: '', emulator: '' }
  const logTo = (name) => (text) => (logs[name] += text)

  const report = {
    version: 3, run: id, server: kind, scenario: sends ? 'interrupted sends' : 'conversation', result: 'failed', fault: fault ?? null, started: started.toISOString(), seconds: 0,
    problem: null, messages: null,
    tested, android: { avd: needs.avd, version: null },
    people: PEOPLE[kind], ...(managed && { connections: {}, paths: [] }), ...(sends && { lostSends: [], remarks: [] }),
    steps: [], record: [], cleanedUp: false
  }
  const say = (line) => console.log(line)
  say(`Groups bench ${id}, ${kind} server${sends ? ', interrupted sends' : ''}${fault ? `, with a fault: ${FAULTS[fault].what}` : ''}`)

  /** Runs one step and reports it: what it was, how it was seen, how long it took and what was there. */
  async function step(name, seenBy, act) {
    checkCancelled()
    const from = Date.now()
    const entry = { name, seenBy, ok: false, ms: 0 }
    report.steps.push(entry)
    try {
      const seen = await act()
      entry.ok = true
      if (Array.isArray(seen)) {
        entry.messages = seen
        if (seenBy === 'server record') report.record = seen
      }
    } catch (error) {
      entry.problem = error.message
      // Whatever runs beside it stops too.
      ending.abort(error)
      throw error
    } finally {
      entry.ms = Date.now() - from
      say(`${entry.ok ? 'ok  ' : 'FAIL'} ${(entry.ms / 1000).toFixed(1).padStart(5)} s  ${name} [${seenBy}]`)
    }
  }

  // Everything the run starts, by what it is. The setup adds the devices that have no app.
  const up = { plus: managed ? new Plus({ people: ['Mina', 'Jo'] }) : undefined }
  up.server = new (managed ? ManagedServer : Server)({ binary: needs.server, folder: place('server'), log: logTo('server') })
  up.desktop = new Desktop({ home: place('desktop'), log: logTo('desktop'), managed: managed && { client: needs.client, helper: needs.helper } })
  up.phone = new Phone({ sdk: needs.sdk, avd: needs.avd, run: id, home: place('phone'), log: logTo('emulator') })
  if (sends) up.ways = { desktop: new Relay({ device: 'desktop app', server: up.server }), jo: new Relay({ device: managed ? "Jo's native client" : 'phone app', server: up.server }) }
  const { server, desktop, phone, plus, ways } = up
  let pictures = 0
  const picture = async (name, of = ['desktop', 'phone']) => {
    const file = (from) => join(out, `${pictures}-${name}-${from}.png`)
    pictures++
    if (of.includes('desktop')) await desktop.picture(file('desktop'))
    if (of.includes('phone')) await phone.picture(file('phone'))
  }

  async function whole() {
    const { group, groups, jo, devices } = await (managed ? managedGroup : privateGroup)({ up, step, needs, place, fault, connections: report.connections, started: () => (report.android.version = phone.android) })
    const record = () => readRecord(server.data, group.group, group.general)
    const shared = { server, desktop, jo, tablet: up.tablet, run: id, fault, step, picture }
    try {
      report.messages = await (sends ? interruptedSends({ ...shared, groups, ways, remark: (text) => report.remarks.includes(text) || report.remarks.push(text) }) : conversation({ ...shared, plus, devices, record }))
    } finally {
      if (sends) report.lostSends = lostSends(ways)
      if (managed) report.paths = pathsOf({ plus, record: groups.flatMap(({ group, channels }) => Object.values(channels).flatMap((channel) => readRecord(server.data, group, channel))), members: groups.flatMap((one) => server.devicesOf(one)) })
    }
    if (managed) await step('Each app went the way the report says', 'server record', () => checkPaths(report.paths))
    const crashes = await phone.crashes()
    if (crashes) throw new Failed('the phone app crashed: ' + crashes.split('\n').find((line) => /Exception|signal/.test(line)))
  }

  const { error, trouble } = await session({
    ending,
    work: whole,
    longest: LONGEST,
    afterFailure: () => Promise.allSettled(['desktop', 'phone'].map((from) => picture('failed', [from]))),
    cleanUp: {
      'the second device': () => up.tablet?.stop(),
      "Jo's native client": () => up.jo?.closeApp(),
      'the desktop app': () => desktop.stop(),
      'the emulator': () => phone.stop(),
      'the server': () => server.stop(),
      ...Object.fromEntries(Object.values(ways ?? {}).map((way) => [`the relay of the ${way.device}`, () => way.stop()])),
      'the Plus stand-in': () => plus?.stop()
    }
  })
  if (error && !(error instanceof Failed) && !(error instanceof Missing)) logs.bench = String(error.stack)
  try {
    // Something that still runs may still use it.
    if (trouble.length) trouble.push(`the run's folder ${basename(folder)} was kept`)
    else rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch (failed) {
    trouble.push(`the run's folder ${basename(folder)} could not be removed (${failed.code})`)
  }
  Object.assign(report, outcome({ error, trouble: trouble.map((text) => redact(text, folder)), fault: FAULTS[fault]?.what }))
  report.problem &&= redact(report.problem, folder)
  report.seconds = Math.round((Date.now() - started) / 1000)
  for (const step of report.steps) if (step.problem) step.problem = redact(step.problem, folder)
  for (const [name, text] of Object.entries(logs)) if (text) appendFileSync(join(out, name + '.log'), redact(text, folder))
  writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n')

  say(report.result === 'passed' ? `PASSED in ${report.seconds} s: ${report.messages} messages, each once, in order, under its sender` : `${report.result.toUpperCase()}: ${report.problem}`)
  if (managed && report.result === 'passed') say("The phone app only signed in and found the Group. Jo's messages went through a native client, not through an app.")
  for (const remark of report.remarks ?? []) say(`Remark: ${remark}`)
  say(`Report: ${relative(process.cwd(), join(out, 'report.json'))}`)
  return { passed: 0, failed: 1, 'not run': 2 }[report.result]
}

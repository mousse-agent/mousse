// One run from start to end: checks what it needs, starts everything for itself alone, runs the scenario, takes
// everything down again and writes the report.
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { needSpace, preparedBuilds, revision, root, withBuilds, work } from './builds.mjs'
import { Desktop } from './desktop.mjs'
import { addDevice, NativeDevice } from './device.mjs'
import { checkCancelled, Failed, Missing, plainEnv, run as call } from './lib.mjs'
import { findSdk, Phone } from './phone.mjs'
import { readRecord } from './record.mjs'
import { CHANNEL, conversation, FAULTS, GROUP } from './scenario.mjs'
import { Server } from './server.mjs'
import { outcome, session } from './session.mjs'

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

async function prerequisites({ avd }) {
  const builds = preparedBuilds()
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

export function runBench({ fault, avd }) {
  if (fault !== undefined && !Object.hasOwn(FAULTS, fault)) throw new Missing(`--fault takes ${Object.keys(FAULTS).join(' or ')}`)
  // From before the builds are checked until everything that uses them is gone.
  return withBuilds('use', () => bench({ fault, avd }))
}

async function bench({ fault, avd }) {
  const needs = await prerequisites({ avd })
  const id = randomBytes(3).toString('hex')
  const started = new Date()
  const tested = { bench: await revision(root), ...needs.builds }
  // From here on Ctrl+C ends the run in order, with a report.
  const ending = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => ending.abort(new Failed('interrupted')))
  const out = join(work, 'runs', `${started.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${id}`)
  mkdirSync(out, { recursive: true })
  const folder = mkdtempSync(join(tmpdir(), `groups-bench-${id}-`))
  const place = (name) => (mkdirSync(join(folder, name), { mode: 0o700 }), join(folder, name))
  const logs = { server: '', desktop: '', emulator: '' }
  const logTo = (name) => (text) => (logs[name] += text)

  const report = {
    version: 1, run: id, result: 'failed', fault: fault ?? null, started: started.toISOString(), seconds: 0,
    problem: null, messages: null,
    tested, android: { avd: needs.avd, version: null },
    people: { Mina: ['desktop app', 'second device: native client, no app'], Jo: ['Android debug app'] },
    steps: [], record: [], cleanedUp: false
  }
  const say = (line) => console.log(line)
  say(`Groups bench ${id}${fault ? `, with a fault: ${FAULTS[fault]}` : ''}`)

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

  const server = new Server({ binary: needs.server, folder: place('server'), log: logTo('server') })
  const desktop = new Desktop({ home: place('desktop'), log: logTo('desktop') })
  const phone = new Phone({ sdk: needs.sdk, avd: needs.avd, run: id, home: place('phone'), log: logTo('emulator') })
  let tablet
  let pictures = 0
  const picture = async (name, of = ['desktop', 'phone']) => {
    const file = (from) => join(out, `${pictures}-${name}-${from}.png`)
    pictures++
    if (of.includes('desktop')) await desktop.picture(file('desktop'))
    if (of.includes('phone')) await phone.picture(file('phone'))
  }

  async function whole() {
    const profileId = () => randomBytes(16).toString('hex')
    let minaFolder, jo, group
    await step('The server gets its keys and certificate', 'bench', () => server.prepare())
    // The slow starts, side by side.
    const starts = await Promise.allSettled([
      step('The desktop app makes its profile', 'bench', async () => void (minaFolder = await desktop.makeProfile())),
      step('An emulator of its own starts, with the phone app', 'bench', async () => {
        await phone.start()
        report.android.version = phone.android
        jo = await phone.install({ app: needs.phone, keys: needs.keys })
      })
    ])
    for (const start of starts) if (start.status === 'rejected') throw start.reason
    const devices = { phone: jo }
    await step('Mina makes the Group and lets Jo in', 'server command line', async () => {
      devices.desktop = await server.keygen('mina.key')
      group = await server.makeGroup({ name: GROUP, owner: 'Mina', ownerKey: 'mina.key', member: 'Jo', memberPublicKey: jo })
      server.provision(minaFolder, { profileId: profileId(), groups: [group.group], keys: { [group.group]: 'mina.key' } })
      await phone.provision({ server, profileId: profileId(), group: group.group, publicKey: jo })
      server.provision(place('tablet'), { profileId: profileId(), groups: [] })
      await server.start()
    })
    await step("Mina's second device joins, approved from the first", 'native client', async () => {
      const first = new NativeDevice({ binary: needs.client, folder: minaFolder })
      try {
        tablet = new NativeDevice({ binary: needs.client, folder: join(folder, 'tablet') })
        await addDevice({ approver: first, added: tablet })
      } finally {
        // The desktop app opens this folder next, and only one client may have it.
        await first.stop()
      }
      devices['second device'] = server.devicesOf(group).find((key) => key !== devices.desktop && key !== jo)
    })
    if (fault === 'lost-history') {
      await server.stop()
      server.keepCopy()
      await server.start()
    }
    await step('The desktop app starts', 'desktop screen', () => desktop.start())
    report.messages = await conversation({ server, desktop, phone, tablet, devices, run: id, fault, step, picture, record: () => readRecord(server.data, group.group, group.general) })
    const crashes = await phone.crashes()
    if (crashes) throw new Failed('the phone app crashed: ' + crashes.split('\n').find((line) => /Exception|signal/.test(line)))
  }

  const { error, trouble } = await session({
    ending,
    work: whole,
    longest: LONGEST,
    afterFailure: () => Promise.allSettled(['desktop', 'phone'].map((from) => picture('failed', [from]))),
    cleanUp: { 'the second device': () => tablet?.stop(), 'the desktop app': () => desktop.stop(), 'the emulator': () => phone.stop(), 'the server': () => server.stop() }
  })
  if (error && !(error instanceof Failed) && !(error instanceof Missing)) logs.bench = String(error.stack)
  try {
    // Something that still runs may still use it.
    if (trouble.length) trouble.push(`the run's folder ${basename(folder)} was kept`)
    else rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch (failed) {
    trouble.push(`the run's folder ${basename(folder)} could not be removed (${failed.code})`)
  }
  Object.assign(report, outcome({ error, trouble: trouble.map((text) => redact(text, folder)), fault: FAULTS[fault] }))
  report.problem &&= redact(report.problem, folder)
  report.seconds = Math.round((Date.now() - started) / 1000)
  for (const step of report.steps) if (step.problem) step.problem = redact(step.problem, folder)
  for (const [name, text] of Object.entries(logs)) if (text) appendFileSync(join(out, name + '.log'), redact(text, folder))
  writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n')

  say(report.result === 'passed' ? `PASSED in ${report.seconds} s: ${report.messages} messages, each once, in order, under its sender` : `${report.result.toUpperCase()}: ${report.problem}`)
  say(`Report: ${relative(process.cwd(), join(out, 'report.json'))}`)
  return { passed: 0, failed: 1, 'not run': 2 }[report.result]
}

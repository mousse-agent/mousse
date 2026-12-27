// One run from start to end: checks what it needs, starts everything for itself alone, runs the scenario, takes
// everything down again and writes the report.
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { needSpace, preparedBuilds, revision, root, work } from './builds.mjs'
import { Desktop } from './desktop.mjs'
import { addDevice, NativeDevice } from './device.mjs'
import { Failed, Missing, plainEnv, run as call, until, within } from './lib.mjs'
import { findSdk, Phone } from './phone.mjs'
import { readRecord } from './record.mjs'
import { CHANNEL, conversation, FAULTS, GROUP } from './scenario.mjs'
import { Server } from './server.mjs'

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
  needSpace(tmpdir(), 8)
  const avds = (await call(join(sdk, 'emulator/emulator'), ['-list-avds'], { env: { ...plainEnv(), HOME: homedir() } })).split('\n').filter((line) => /^[\w.-]+$/.test(line))
  if (avd ? !avds.includes(avd) : !avds.length) throw new Missing(avd ? `there is no AVD called ${avd}` : 'there is no Android virtual device (AVD) on this computer')
  return { ...builds, sdk, avd: avd ?? avds[0] }
}

/** The programs that still run in the run's folder or were told of it. */
function leftovers(folder) {
  return readdirSync('/proc').filter((pid) => /^\d+$/.test(pid) && +pid !== process.pid).flatMap((pid) => {
    try {
      const name = readFileSync(`/proc/${pid}/comm`, 'utf8').trim()
      // adb's own server may have been started from here, and every program that uses adb shares it.
      const ours = name !== 'adb' && (readlinkSync(`/proc/${pid}/cwd`).startsWith(folder) || ['cmdline', 'environ'].some((file) => readFileSync(`/proc/${pid}/${file}`, 'utf8').includes(folder)))
      return ours ? [{ pid: +pid, name }] : []
    } catch {
      // It ended meanwhile, or belongs to somebody else.
      return []
    }
  })
}

/** Waits a moment for the helpers of what was stopped, then ends any that stay. Gives their names. */
async function endLeftovers(folder) {
  const gone = await until('', 6000, () => (leftovers(folder).length ? undefined : true), 500).catch(() => false)
  if (gone) return []
  const left = leftovers(folder)
  for (const { pid } of left) process.kill(pid, 'SIGKILL')
  return left.map(({ name }) => name)
}

export async function runBench({ fault, avd }) {
  if (fault && !FAULTS[fault]) throw new Missing(`--fault takes ${Object.keys(FAULTS).join(' or ')}`)
  const needs = await prerequisites({ avd })
  const id = randomBytes(3).toString('hex')
  const started = new Date()
  const out = join(work, 'runs', `${started.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${id}`)
  mkdirSync(out, { recursive: true })
  const folder = mkdtempSync(join(tmpdir(), `groups-bench-${id}-`))
  const place = (name) => (mkdirSync(join(folder, name), { mode: 0o700 }), join(folder, name))
  const logs = { server: '', desktop: '', emulator: '' }
  const logTo = (name) => (text) => (logs[name] += text)

  const report = {
    version: 1, run: id, result: 'failed', fault: fault ?? null, started: started.toISOString(), seconds: 0,
    problem: null, messages: null,
    tested: { bench: await revision(root), ...needs.builds }, android: { avd: needs.avd, version: null },
    people: { Mina: ['desktop app', 'second device: native client, no app'], Jo: ['Android debug app'] },
    steps: [], record: [], cleanedUp: false
  }
  const say = (line) => console.log(line)
  say(`Groups bench ${id}${fault ? `, with a fault: ${FAULTS[fault]}` : ''}`)

  let stopped
  const interrupted = new Promise((_, fail) => (stopped = () => fail(new Failed('interrupted'))))
  interrupted.catch(() => {})
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stopped)

  /** Runs one step and reports it: what it was, how it was seen, how long it took and what was there. */
  async function step(name, seenBy, act) {
    const from = Date.now()
    const entry = { name, seenBy, ok: false, ms: 0 }
    report.steps.push(entry)
    try {
      const seen = await Promise.race([act(), interrupted])
      entry.ok = true
      if (Array.isArray(seen)) {
        entry.messages = seen
        if (seenBy === 'server record') report.record = seen
      }
    } catch (error) {
      entry.problem = error.message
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
      tablet = new NativeDevice({ binary: needs.client, folder: join(folder, 'tablet') })
      try {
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

  try {
    const done = await within(Promise.race([whole().then(() => true), interrupted]), LONGEST)
    if (!done) throw new Failed(`the run took longer than ${LONGEST / 60_000} minutes`)
    if (fault) throw new Failed(`nothing noticed the fault: ${FAULTS[fault]}`)
    report.result = 'passed'
  } catch (error) {
    report.problem = redact(error.message, folder)
    if (!(error instanceof Failed) && !(error instanceof Missing)) logs.bench = String(error.stack)
    if (error instanceof Missing) report.result = 'not run'
    for (const from of ['desktop', 'phone']) await within(picture('failed', [from]).catch(() => {}), 10_000)
  }

  const cleanUp = await Promise.allSettled([tablet?.stop(), desktop.stop(), phone.stop(), server.stop()])
  const left = await endLeftovers(folder)
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  const trouble = cleanUp.filter((result) => result.status === 'rejected').map((result) => redact(result.reason.message, folder))
  if (left.length) trouble.push('had to end: ' + left.join(', '))
  report.cleanedUp = trouble.length ? trouble : true
  report.seconds = Math.round((Date.now() - started) / 1000)
  for (const step of report.steps) if (step.problem) step.problem = redact(step.problem, folder)
  for (const [name, text] of Object.entries(logs)) if (text) appendFileSync(join(out, name + '.log'), redact(text, folder))
  writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n')

  say(report.result === 'passed' ? `PASSED in ${report.seconds} s: ${report.messages} messages, each once, in order, under its sender` : `${report.result.toUpperCase()}: ${report.problem}`)
  say(`Report: ${relative(process.cwd(), join(out, 'report.json'))}`)
  return { passed: 0, failed: 1, 'not run': 2 }[report.result]
}

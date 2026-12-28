// One run from start to end: checks what it needs, starts everything for itself alone, runs the scenario, takes
// everything down again and writes the report.
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { ALWAYS, needSpace, preparedBuilds, revision, root, withBuilds } from './builds.mjs'
import { Desktop } from './desktop.mjs'
import { Keyring, needKeyring } from './keyring.mjs'
import { Failed, Missing, plainEnv, run as call } from './lib.mjs'
import { ManagedServer } from './managed.mjs'
import { findSdk, Phone } from './phone.mjs'
import { Plus } from './plus.mjs'
import { readRecord } from './record.mjs'
import { Relay } from './relay.mjs'
import { openRun } from './report.mjs'
import { conversation, FAULTS } from './scenario.mjs'
import { interruptedSends, lostSends } from './sends.mjs'
import { Server } from './server.mjs'
import { session, summary } from './session.mjs'
import { managedGroup, privateGroup } from './setup.mjs'

/** A run that takes longer than this has hung somewhere no step noticed. */
const LONGEST = 12 * 60_000

/** What a run with the apps needs, checked before anything starts. `managed`: also the debug helper and client. */
export async function prerequisites({ avd, managed }) {
  const builds = preparedBuilds(managed ? [...ALWAYS, 'managed'] : ALWAYS)
  const sdk = findSdk()
  needKeyring()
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
  const tested = { bench: await revision(root), ...needs.builds }
  const { id, out, ending, report, say, place, logTo, step, close } = openRun()
  Object.assign(report, {
    server: kind, scenario: sends ? 'interrupted sends' : 'conversation', fault: fault ?? null, messages: null,
    tested, android: { avd: needs.avd, version: null },
    people: PEOPLE[kind], ...(managed && { connections: {}, paths: [] }), ...(sends && { arrived: null, unmet: [], lostSends: [] })
  })
  say(`Groups bench ${id}, ${kind} server${sends ? ', interrupted sends' : ''}${fault ? `, with a fault: ${FAULTS[fault].what}` : ''}`)

  // Everything the run starts, by what it is. The setup adds the devices that have no app.
  const up = { plus: managed ? new Plus({ people: ['Mina', 'Jo'] }) : undefined }
  up.server = new (managed ? ManagedServer : Server)({ binary: needs.server, folder: place('server'), log: logTo('server') })
  up.keyring = new Keyring({ home: place('keyring'), log: logTo('keyring') })
  up.desktop = new Desktop({ home: place('desktop'), log: logTo('desktop'), keyring: up.keyring, managed: managed && { client: needs.client, helper: needs.helper } })
  up.phone = new Phone({ sdk: needs.sdk, avd: needs.avd, run: id, home: place('phone'), log: logTo('emulator') })
  if (sends) up.ways = { desktop: new Relay({ device: 'desktop app', server: up.server }), jo: new Relay({ device: managed ? "Jo's native client" : 'phone app', server: up.server }) }
  const { server, desktop, keyring, phone, plus, ways } = up
  let pictures = 0
  const picture = async (name, of = ['desktop', 'phone']) => {
    const file = (from) => join(out, `${pictures}-${name}-${from}.png`)
    pictures++
    if (of.includes('desktop')) await desktop.picture(file('desktop'))
    if (of.includes('phone')) await phone.picture(file('phone'))
  }

  async function whole() {
    await step('The desktop gets a system keyring of its own', 'bench', () => keyring.start())
    const { group, groups, jo, devices } = await (managed ? managedGroup : privateGroup)({ up, step, needs, place, fault, connections: report.connections, started: () => (report.android.version = phone.android) })
    const record = () => readRecord(server.data, group.group, group.general)
    const shared = { server, desktop, jo, tablet: up.tablet, run: id, fault, step, picture }
    try {
      if (sends) ({ written: report.messages, arrived: report.arrived } = await interruptedSends({ ...shared, groups, ways, unmet: report.unmet }))
      else report.messages = await conversation({ ...shared, plus, devices, record })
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
      'the desktop app and its keyring': () => desktop.stop().finally(() => keyring.stop()),
      'the emulator': () => phone.stop(),
      'the server': () => server.stop(),
      ...Object.fromEntries(Object.values(ways ?? {}).map((way) => [`the relay of the ${way.device}`, () => way.stop()])),
      'the Plus stand-in': () => plus?.stop()
    }
  })
  return close({ error, trouble, fault: FAULTS[fault]?.what, summary })
}

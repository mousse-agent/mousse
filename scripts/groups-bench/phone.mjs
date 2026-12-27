// The real debug APK on an emulator this run starts and ends, used through its screen: taps and typed keys in, what
// Android's accessibility tree says is on screen out.
import { existsSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { join } from 'node:path'
import WebSocket from 'ws'
import { announce, Failed, listens, Missing, own, plainEnv, portFree, run, sleep, turn, until, within } from './lib.mjs'

const APP = 'com.ryspa.mousse.client'
const KEYS = 'com.ryspa.mousse.benchkeys'
/** Emulators on one computer at a time, everyone's counted. */
const MOST = 3

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const plain = (text) => text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (all, ten, hex, name) => (ten ? String.fromCodePoint(+ten) : hex ? String.fromCodePoint(parseInt(hex, 16)) : (ENTITIES[name] ?? all)))

/** Everything named on the screen, in reading order, from what `uiautomator dump` printed. */
export function readScreen(xml) {
  const nodes = []
  for (const [node] of xml.matchAll(/<node [^>]*>/g)) {
    const value = (name) => plain(new RegExp(` ${name}="([^"]*)"`).exec(node)?.[1] ?? '')
    const [left, top, right, bottom] = (value('bounds').match(/\d+/g) ?? []).map(Number)
    const kind = value('class').split('.').at(-1)
    const name = value('text') || value('content-desc')
    if ((name || kind === 'EditText') && bottom > top) nodes.push({ name, kind, enabled: value('enabled') === 'true', x: (left + right) >> 1, y: (top + bottom) >> 1 })
  }
  return nodes
}

/**
 * The rows of the open chat, or undefined while none is open. Each delivered message starts with its "Select message"
 * control, then its sender ("You:" for one's own), then its words. One still on its way has no such control and shows
 * as part of the row before it, so it makes that row's words differ.
 */
export function readChat(nodes) {
  const names = nodes.map((node) => node.name)
  const start = names.indexOf('Messages')
  const end = nodes.findIndex((node, at) => at > start && node.kind === 'EditText')
  if (start < 0 || end < 0) return undefined
  const rows = []
  for (const name of names.slice(start + 1, end)) {
    if (name === 'Select message') rows.push([])
    else rows.at(-1)?.push(name.trim())
  }
  return rows.map(([sender = '', ...words]) => ({
    sender: sender.replace(/\s*:$/, ''),
    // The composer's own buttons come after the last message.
    text: words.filter((word) => word !== ':' && word !== 'Emoji').join('\n').replace(/^: /, '')
  }))
}

/**
 * The same with the message that is not confirmed, if there is one, as a last row that is `waiting`, and what the app
 * `says` of it. The app keeps at most one and shows it last: "You:" without the control before a delivered message.
 */
export function readWhole(nodes) {
  const start = nodes.findIndex((node) => node.name === 'Messages')
  const at = start < 0 ? -1 : nodes.findLastIndex((node, index) => index > start && /^You\s*:$/.test(node.name.trim()) && nodes[index - 1].name !== 'Select message')
  if (at < 0) return readChat(nodes)
  const end = nodes.findIndex((node, index) => index > at && node.kind === 'EditText')
  if (end < 0) return undefined
  const says = nodes.slice(at + 2, end).find((node) => /sent/.test(node.name))?.name
  return [...readChat([...nodes.slice(0, at), ...nodes.slice(end)]), { sender: 'You', text: nodes[at + 1].name.trim(), waiting: true, says: says?.replace(/\s*·.*$/, '') }]
}

/** The control named `name` in the part of the list of Groups that is about `group`. */
export function inGroup(nodes, group, name) {
  const start = nodes.findIndex((node) => node.name === 'Group info for ' + group)
  const rest = start < 0 ? [] : nodes.slice(start + 1)
  const end = rest.findIndex((node) => node.name.startsWith('Group info for '))
  return rest.slice(0, end < 0 ? undefined : end).find((node) => node.name === name && node.enabled)
}

/** A name that is reserved for never being one. */
const NO_DNS = 'nowhere.invalid'
/** Whether each network in what `dumpsys connectivity` says looks names up there alone, and there is a network at all. */
export function namesCut(said) {
  const networks = said.split('\n').filter((line) => line.includes('NetworkAgentInfo{'))
  return networks.length > 0 && networks.every((line) => line.includes(` UsePrivateDns: true PrivateDnsServerName: ${NO_DNS} `))
}

const UNNAMED = 'Unnamed Group'
/** What the app calls a hosted Group, whose ID is `space`, that it has never been inside, once it has tried it. */
const nameless = (space) => 'Group ' + space.slice(0, 6)

/**
 * The control that opens that Group on this screen now, if there is one. A Group without any name could be another one,
 * so it counts only when it is alone.
 */
export function refusedRow(nodes, space) {
  const rows = nodes.filter((node) => node.enabled)
  const unnamed = rows.filter((node) => node.name === 'Group info for ' + UNNAMED)
  return rows.find((node) => node.name.startsWith(`Group info for ${nameless(space)}, not reachable right now`)) ?? (unnamed.length === 1 ? unnamed[0] : undefined)
}
/** The code in the app's words about that Group when it does not open it, if these are such words. */
export function refusal(words, space) {
  const [, name, code] = /^(.+?) can’t be opened(?: right now)?\. .*\((\w+)\)/.exec(words) ?? []
  return [UNNAMED, nameless(space)].includes(name) ? code : undefined
}

/** Runs `expression` in the page behind a WebView's DevTools `socket`, and gives what it is. */
async function evaluate(socket, expression) {
  const pages = await within(
    new Promise((done, fail) =>
      get({ socketPath: socket, path: '/json', headers: { host: 'localhost' }, agent: false }, (answer) => {
        let text = ''
        answer.on('data', (part) => (text += part)).once('end', () => done(text)).once('error', fail)
      }).once('error', fail)
    ),
    10_000
  )
  const page = JSON.parse(pages ?? '[]').find((one) => one.type === 'page')
  if (!page) throw new Error('the page of the phone app is not open yet')
  const tools = new WebSocket(`ws+unix:${socket}:/devtools/page/${page.id}`)
  try {
    const answer = await within(
      new Promise((done, fail) => {
        tools.once('error', fail).once('open', () => tools.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } })))
        tools.on('message', (data) => done(JSON.parse(data)))
      }),
      10_000
    )
    if (!answer?.result || answer.result.exceptionDetails) throw new Error('the page of the phone app gave no answer')
    return answer.result.result.value
  } finally {
    tools.terminate()
  }
}

export class Phone {
  device = 'phone'
  called = 'The phone'
  seenBy = 'phone screen'

  /** `tools`: what reaches the computer around it; the tests give their own. */
  constructor({ sdk, avd, run: id, home, log, tools }) {
    Object.assign(this, { sdk, avd, log, id: 'groups-bench-' + id })
    this.tools = { run, own, listens, portFree, announce, turn: () => turn('mousse-groups-bench-emulator', 120_000), every: 1000, ...tools }
    this.adbPath = join(sdk, 'platform-tools/adb')
    this.env = { ...plainEnv(), HOME: process.env.HOME, ANDROID_SDK_ROOT: sdk, ANDROID_HOME: sdk }
    // Its throwaway layers go to ANDROID_TMP. Without it they are in a folder of /tmp that emulators share, where those of
    // a killed one stay.
    this.emulatorEnv = { ...this.env, TMPDIR: home, ANDROID_TMP: home }
    // The run's own adb server. It looks for no device by itself, on USB, among the emulators or in the network, so it
    // knows only the one it is told of. adb starts a server anew when one has ended: that one then knows none.
    this.socket = join(home, 'adb.sock')
    this.private = ['-L', 'localfilesystem:' + this.socket]
    this.privateEnv = { ...this.env, TMPDIR: home, ADB_USB: '0', ADB_EMU: '0', ADB_MDNS: '0' }
  }

  /**
   * Throws unless the emulator on this run's port is the one it started: its own child must still run, must itself be
   * what listens there, and must answer with this run's name.
   */
  async mine() {
    const { child, running } = this.process
    const port = Number(this.serial.slice(9))
    if (!running()) throw new Failed("this run's emulator has ended")
    if (!this.tools.listens(child.pid, [port, port + 1])) throw new Error(`this run's emulator does not listen on port ${port}`)
    const id = (await this.tools.run(this.adbPath, ['-s', this.serial, 'emu', 'avd', 'id'], { env: this.env, timeout: 5000 })).split('\n')[0].trim()
    if (id !== this.id) throw new Failed(`${this.serial} is not this run's emulator`)
    if (!running()) throw new Failed("this run's emulator has ended")
  }

  /**
   * One command on this run's own emulator, and on no other. What binds it is not the check before it but where it goes:
   * to one connection of the run's own adb server, which that server made to the run's own child (`connectAdb`) and never
   * makes again to anything else. Without that server or that connection the command reaches nothing.
   */
  async adb(args, options) {
    if (!this.transport) throw new Error('this run has no emulator')
    await this.mine()
    return this.tools.run(this.adbPath, [...this.private, '-t', this.transport, ...args], { env: this.privateEnv, ...options })
  }
  shell(command, options) {
    return this.adb(['shell', command], options)
  }

  /** Every emulator that everybody's adb server knows, to count them. Nothing is ever asked of one through it. */
  async listed() {
    return (await this.tools.run(this.adbPath, ['devices'], { env: this.env })).match(/^emulator-\d+/gm) ?? []
  }

  /** The number of the only connection the run's own adb server has, once there is one. */
  async connection() {
    if (!this.server.running()) throw new Failed("this run's adb has ended")
    const rows = (await this.tools.run(this.adbPath, [...this.private, 'devices', '-l'], { env: this.privateEnv })).trim().split('\n').slice(1)
    if (rows.length > 1 || rows.some((row) => !row.startsWith(this.serial + ' '))) throw new Failed("this run's adb knows a device that is not its own")
    return /transport_id:(\d+)$/.exec(rows[0] ?? '')?.[1]
  }

  /**
   * Starts the run's own adb server and tells it of the emulator. That the run's own child listens there, before and
   * after, says who took the connection.
   */
  async connectAdb() {
    this.server = this.tools.own(this.adbPath, [...this.private, 'server', 'nodaemon'], { env: this.privateEnv, log: this.log })
    await until("this run's adb takes its emulator", 60_000, async () => {
      if (!this.server.running()) throw new Failed("this run's adb has ended")
      await this.mine()
      await this.tools.announce(this.socket, Number(this.serial.slice(9)) + 1)
      await this.mine()
      return true
    }, this.tools.every)
  }

  /**
   * Starts the emulator and gives its name in adb. One bench at a time, until everybody's adb lists the new one: two that
   * count at the same moment would both find room for the last.
   */
  async launch() {
    const done = await this.tools.turn()
    try {
      const others = await this.listed()
      if (others.length >= MOST) throw new Missing(`${others.length} emulators already run on this computer; at most ${MOST} may. Wait for one to end`)
      const serial = await this.freeSerial(others)
      this.process = this.tools.own(
        join(this.sdk, 'emulator/emulator'),
        // Read-only: whatever happens in it goes to a throwaway layer, never to the AVD. With Vulkan on, the emulator's
        // software renderer crashes now and then.
        ['-avd', this.avd, '-id', this.id, '-port', serial.slice(9), '-read-only', '-no-snapshot', '-no-window', '-no-audio', '-no-boot-anim', '-no-metrics', '-feature', '-Vulkan', '-gpu', 'swangle', '-memory', '2560'],
        { env: this.emulatorEnv, log: this.log }
      )
      const now = await until('adb lists the emulator', 90_000, async () => {
        if (!this.process.running()) throw new Failed('the emulator ended while starting')
        const all = await this.listed()
        return all.includes(serial) ? all : undefined
      }, this.tools.every)
      // Something other than a bench started one meanwhile. This run's own makes room.
      if (now.length > MOST) throw new Missing(`${now.length} emulators run on this computer; at most ${MOST} may. Wait for one to end`)
      return serial
    } finally {
      await done()
    }
  }

  async freeSerial(taken) {
    for (let port = 5600; port < 5680; port += 2)
      if (!taken.includes('emulator-' + port) && (await this.tools.portFree(port)) && (await this.tools.portFree(port + 1))) return 'emulator-' + port
    throw new Missing('no free port for an emulator')
  }

  async start() {
    this.serial = await this.launch()
    await this.connectAdb()
    this.transport = await until("this run's adb lists its emulator", 30_000, () => this.connection(), this.tools.every)
    await until('Android starts', 240_000, async () => (await this.shell('getprop sys.boot_completed', { timeout: 5000 })).trim() === '1' || undefined, this.tools.every)
    for (const scale of ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale']) await this.shell(`settings put global ${scale} 0`)
    // A slow computer makes Android's own screens late; its "isn't responding" question must not cover the app.
    await this.shell('settings put global hide_error_dialogs 1; settings put secure show_ime_with_hard_keyboard 0; svc power stayon true; wm dismiss-keyguard')
    this.android = (await this.shell('getprop ro.build.version.release')).trim()
  }

  /** The app with no data of an earlier use. */
  async install(app) {
    for (const name of [APP, KEYS]) if ((await this.shell(`pm list packages ${name}`)).includes(name)) await this.adb(['uninstall', name])
    await this.adb(['install', app], { timeout: 180_000 })
  }

  /** A device key in the app's Keystore, under this name. Gives its public half. */
  async makeKey(keys, alias) {
    await this.adb(['install', '-t', keys])
    const said = await this.shell(`am instrument -w -r -e alias ${alias} ${KEYS}/.MakeKey`)
    await this.adb(['uninstall', KEYS])
    const key = /publicKey=(04[0-9a-f]{128})/.exec(said)?.[1]
    if (!key) throw new Failed('the phone made no device key: ' + said.trim().split('\n').slice(-2).join(' '))
    return key
  }

  /**
   * The app's private Groups profile, as its enrollment will write it, and the way to the server's port, or to the one
   * of a relay before it. `enrollments`: each Group's ID with the name and public half of the key for it.
   */
  async provision({ server, port = server.port, profileId, enrollments }) {
    const base64 = (value) => Buffer.from(value, 'hex').toString('base64')
    const profile = {
      profileId, address: `127.0.0.1:${port}`, caDer: server.ca.toString('base64'), spkiSha256: base64(server.spki), serverPublicKey: base64(server.key),
      enrollments: enrollments.map(({ group, publicKey, alias }) => ({ groupId: group, devicePublicKey: base64(publicKey), keyAlias: alias }))
    }
    await this.adb(['shell', '-T', `run-as ${APP} sh -c 'umask 077; mkdir -p no_backup/mousse-groups; cat > no_backup/mousse-groups/profile.json'`], { input: JSON.stringify(profile) })
    this.port = port
    await this.reach(this.port)
  }

  /** The phone's own loopback reaches this port of this computer, or no longer does. */
  reach(port) {
    return this.adb(['reverse', `tcp:${port}`, `tcp:${port}`])
  }
  disconnect() {
    return this.adb(['reverse', '--remove', `tcp:${this.port}`])
  }

  async screen() {
    return readScreen(await this.adb(['exec-out', 'uiautomator', 'dump', '/dev/tty'], { timeout: 20_000 }))
  }
  async tap(name, ms = 30_000) {
    const { x, y } = await until(`"${name}" is on the phone`, ms, async () => (await this.screen()).findLast((node) => node.name === name && node.enabled))
    await this.touch({ x, y })
  }
  touch({ x, y }) {
    return this.shell(`input tap ${x} ${y}`)
  }

  async openApp() {
    await this.shell(`am start -W -n ${APP}/.MainActivity`)
  }
  closeApp() {
    return this.shell(`am force-stop ${APP}`)
  }

  /**
   * From here on Android looks up every name through a private DNS server that cannot exist, and falls back to no other.
   * That is read from its own state, without asking for any name. It says nothing of a connection to a bare address.
   */
  async cutNames() {
    await this.shell(`settings put global private_dns_specifier ${NO_DNS}; settings put global private_dns_mode hostname`)
    await until('every network of the phone has the DNS server that is not there', 20_000, async () => namesCut(await this.shell('dumpsys connectivity --short')) || undefined)
  }

  /**
   * Sets the Mousse Plus that the app signs in to, where the app's own setting keeps it. The setting itself takes only
   * https addresses. It goes through the page's DevTools, on a socket in the run's folder.
   */
  async usePlus(url) {
    const pid = await until('the phone app runs', 20_000, async () => /^\d+/.exec(await this.shell(`pidof ${APP}; true`))?.[0])
    const socket = join(this.privateEnv.TMPDIR, 'webview.sock')
    await this.adb(['forward', 'localfilesystem:' + socket, 'localabstract:webview_devtools_remote_' + pid])
    // The page reads it when it starts, so the one that is there now is loaded anew.
    const [name, value] = ['mousse.plus.address', url].map((text) => JSON.stringify(text))
    await until('the phone app takes the address of the Plus stand-in', 30_000, async () => {
      if (await evaluate(socket, `!globalThis.beforeAddress && localStorage.getItem(${name}) === ${value}`)) return true
      await evaluate(socket, `globalThis.beforeAddress = true; localStorage.setItem(${name}, ${value}); location.reload()`)
    })
    await this.adb(['forward', '--remove', 'localfilesystem:' + socket])
  }

  /** Signs in through the app's own screens. `approve` gets the code it shows, for the website that would ask for it. */
  async signIn(approve) {
    await this.tap('Sign in with Mousse ID')
    await approve(await until('the phone shows its sign-in code', 40_000, async () => (await this.screen()).map((node) => node.name).find((name) => /^[B-Z]{4}-?[B-Z]{4}$/.test(name))))
    await until('the phone is signed in', 40_000, async () => (await this.screen()).some((node) => node.name === 'Signed in to Mousse ID') || undefined)
    await this.tap('Continue')
  }

  /**
   * Why the app does not open the hosted Group with this ID: the code in what it says after a tap on it. The app tries
   * the Group by itself too, and gives its row another name at any moment. So each look at the screen decides anew what
   * to touch, and only at what that same look has shown.
   */
  refusedGroup(space) {
    let tapped = -Infinity
    return until('the phone says why it does not open the Group', 90_000, async () => {
      const screen = await this.screen()
      const shown = (name) => screen.findLast((node) => node.name === name && node.enabled)
      const code = tapped > 0 ? screen.map((node) => refusal(node.name, space)).find(Boolean) : undefined
      if (code) return code
      // After its first sign-in the app shows what is new in it, over everything else.
      if (shown("What's new in Mousse")) {
        const close = shown('Close')
        if (close) await this.touch(close)
        return
      }
      // The Group is open and says nothing yet. Its row can still be read behind that, but not touched.
      if (shown('Group info')) return
      const row = refusedRow(screen, space)
      if (!row) {
        const tab = !shown('Add a Group') && shown('Groups')
        if (tab) await this.touch(tab)
      } else if (Date.now() - tapped > 5000) {
        tapped = Date.now()
        await this.touch(row)
      }
    })
  }

  /** `group`: which one, when there are more. An open chat is left first. */
  async openChannel(channel, group) {
    if (!group) {
      await this.tap('Open Groups')
      await this.tap('Open #' + channel)
      return until('the channel opens on the phone', 30_000, () => this.transcript())
    }
    // Each look at the screen decides anew what to touch, as the list of Groups is still coming in.
    await until(`#${channel} of ${group} opens on the phone`, 40_000, async () => {
      const screen = await this.screen()
      const shown = (name) => screen.findLast((node) => node.name === name && node.enabled)
      if (readChat(screen)) {
        const above = screen.slice(0, screen.findIndex((node) => node.name === 'Messages')).map((node) => node.name)
        if (above.includes('#' + channel) && above.includes(group)) return true
      }
      const next = inGroup(screen, group, 'Open #' + channel) ?? inGroup(screen, group, 'Expand ' + group) ?? shown('Back') ?? shown('Open Groups')
      if (next) await this.touch(next)
    }, 400)
  }
  /** Leaves the channel and opens it again: how a person on a private server sees what is new. */
  async reopenChannel(channel, group) {
    await this.tap('Back')
    await (group ? this.openChannel(channel, group) : this.tap('Open #' + channel))
  }

  async write(text) {
    if (!/^[\w ,.-]+$/.test(text)) throw new Error('only plain words can be typed on the phone')
    const { x, y } = await until('the message box is on the phone', 20_000, async () => (await this.screen()).findLast((node) => node.kind === 'EditText'))
    await this.shell(`input tap ${x} ${y}`)
    await sleep(500)
    await this.shell(`input text '${text.replaceAll(' ', '%s')}'`)
    await until('the words are in the box', 10_000, async () => (await this.screen()).some((node) => node.kind === 'EditText' && node.name === text) || undefined)
    await this.tap('Send')
  }
  /** The same with a message that will not get through: the app says that by itself. */
  tryToWrite(text) {
    return this.write(text)
  }
  retry() {
    return this.tap('Retry')
  }
  async chat() {
    return readWhole(await this.screen())
  }

  async transcript() {
    return readChat(await this.screen())
  }

  async picture(path) {
    writeFileSync(path, await this.adb(['exec-out', 'screencap', '-p'], { encoding: 'buffer' }))
  }

  /** What Android's log says of this app: its crashes, never its messages. */
  async crashes() {
    const log = await this.adb(['logcat', '-b', 'crash', '-d'])
    return log.includes(APP) ? log : ''
  }

  /** Ends the emulator and the adb server this run started, as their parent. */
  async stop() {
    try {
      await this.process?.stop(20_000)
    } finally {
      await this.server?.stop()
      // A command that came just after its end has made adb start another there. This does nothing when there is none.
      if (this.server) await this.tools.run(this.adbPath, [...this.private, 'kill-server'], { env: this.privateEnv, timeout: 5000 })
    }
  }
}

export function findSdk() {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(process.env.HOME ?? '', 'Android/Sdk')
  for (const file of ['platform-tools/adb', 'emulator/emulator']) if (!existsSync(join(sdk, file))) throw new Missing(`${file} was not found in the Android SDK (${sdk}). Set ANDROID_HOME`)
  return sdk
}

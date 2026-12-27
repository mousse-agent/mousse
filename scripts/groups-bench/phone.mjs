// The real debug APK on an emulator this run starts and ends, used through its screen: taps and typed keys in, what
// Android's accessibility tree says is on screen out.
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Failed, listens, Missing, own, plainEnv, portFree, run, sleep, turn, until } from './lib.mjs'

const APP = 'com.ryspa.mousse.client'
const KEYS = 'com.ryspa.mousse.benchkeys'
const KEY_ALIAS = 'groups-bench'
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

export class Phone {
  /** `tools`: what reaches the computer around it; the tests give their own. */
  constructor({ sdk, avd, run: id, home, log, tools }) {
    Object.assign(this, { sdk, avd, log, id: 'groups-bench-' + id })
    this.tools = { run, own, listens, portFree, turn: () => turn('mousse-groups-bench-emulator', 120_000), every: 1000, ...tools }
    this.adbPath = join(sdk, 'platform-tools/adb')
    this.env = { ...plainEnv(), HOME: process.env.HOME, ANDROID_SDK_ROOT: sdk, ANDROID_HOME: sdk }
    // Its throwaway layers go to ANDROID_TMP. Without it they are in a folder of /tmp that emulators share, where those of
    // a killed one stay.
    this.emulatorEnv = { ...this.env, TMPDIR: home, ANDROID_TMP: home }
  }

  /**
   * adb's connection (transport) to the emulator behind this name, once that is known to be the one this run started.
   * The name is only a port, which the next emulator may take. So this run's own child must still run, must itself be
   * what listens there, and must answer with this run's name, before every single command.
   */
  async mine(serial) {
    const { child, running } = this.process
    const port = Number(serial.slice(9))
    if (!running()) throw new Failed("this run's emulator has ended")
    if (!this.tools.listens(child.pid, [port, port + 1])) throw new Error(`this run's emulator does not listen on port ${port}`)
    const transport = (await this.listed()).get(serial)
    if (!transport) throw new Error(`adb does not list ${serial}`)
    const id = (await this.tools.run(this.adbPath, ['-s', serial, 'emu', 'avd', 'id'], { env: this.env, timeout: 5000 })).split('\n')[0].trim()
    if (id !== this.id) throw new Failed(`${serial} is not this run's emulator`)
    if (!running()) throw new Failed("this run's emulator has ended")
    return transport
  }

  /**
   * One command on this run's own emulator, and on no other. It goes to the connection, not to the name: adb gives a
   * successor under the same name another connection, so one that comes between the check and the command gets nothing.
   */
  async adb(args, options) {
    if (!this.transport) throw new Error('this run has no emulator')
    if ((await this.mine(this.serial)) !== this.transport) throw new Failed("adb lost its connection to this run's emulator")
    return this.tools.run(this.adbPath, ['-t', this.transport, ...args], { env: this.env, ...options })
  }
  shell(command, options) {
    return this.adb(['shell', command], options)
  }

  /** Every emulator adb knows, with its connection's number. */
  async listed() {
    const rows = await this.tools.run(this.adbPath, ['devices', '-l'], { env: this.env })
    return new Map([...rows.matchAll(/^(emulator-\d+)\s.*?(?:transport_id:(\d+))?$/gm)].map(([, serial, transport]) => [serial, transport]))
  }

  /**
   * Starts the emulator and gives its name in adb, which nothing may use before `mine` agreed. One bench at a time, until
   * adb lists the new one: two that count at the same moment would both find room for the last.
   */
  async launch() {
    const done = await this.tools.turn()
    try {
      const others = await this.listed()
      if (others.size >= MOST) throw new Missing(`${others.size} emulators already run on this computer; at most ${MOST} may. Wait for one to end`)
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
        return all.has(serial) ? all : undefined
      }, this.tools.every)
      // Something other than a bench started one meanwhile. This run's own makes room.
      if (now.size > MOST) throw new Missing(`${now.size} emulators run on this computer; at most ${MOST} may. Wait for one to end`)
      return serial
    } finally {
      await done()
    }
  }

  async freeSerial(taken) {
    for (let port = 5600; port < 5680; port += 2)
      if (!taken.has('emulator-' + port) && (await this.tools.portFree(port)) && (await this.tools.portFree(port + 1))) return 'emulator-' + port
    throw new Missing('no free port for an emulator')
  }

  async start() {
    this.serial = await this.launch()
    // The connection it has once Android is up is the one every command uses from then on.
    this.transport = await until('Android starts', 240_000, async () => {
      const transport = await this.mine(this.serial)
      const up = await this.tools.run(this.adbPath, ['-t', transport, 'shell', 'getprop sys.boot_completed'], { env: this.env, timeout: 5000 })
      return up.trim() === '1' ? transport : undefined
    }, this.tools.every)
    for (const scale of ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale']) await this.shell(`settings put global ${scale} 0`)
    // A slow computer makes Android's own screens late; its "isn't responding" question must not cover the app.
    await this.shell('settings put global hide_error_dialogs 1; settings put secure show_ime_with_hard_keyboard 0; svc power stayon true; wm dismiss-keyguard')
    this.android = (await this.shell('getprop ro.build.version.release')).trim()
  }

  /** The app with no data of an earlier use, and a device key in its Keystore. Gives the key's public half. */
  async install({ app, keys }) {
    for (const name of [APP, KEYS]) if ((await this.shell(`pm list packages ${name}`)).includes(name)) await this.adb(['uninstall', name])
    await this.adb(['install', app], { timeout: 180_000 })
    await this.adb(['install', '-t', keys])
    const said = await this.shell(`am instrument -w -r -e alias ${KEY_ALIAS} ${KEYS}/.MakeKey`)
    await this.adb(['uninstall', KEYS])
    const key = /publicKey=(04[0-9a-f]{128})/.exec(said)?.[1]
    if (!key) throw new Failed('the phone made no device key: ' + said.trim().split('\n').slice(-2).join(' '))
    return key
  }

  /** The app's private Groups profile, as its enrollment will write it, and the way to the server's port. */
  async provision({ server, profileId, group, publicKey }) {
    const base64 = (value) => Buffer.from(value, 'hex').toString('base64')
    const profile = {
      profileId, address: server.address, caDer: server.ca.toString('base64'), spkiSha256: base64(server.spki), serverPublicKey: base64(server.key),
      enrollments: [{ groupId: group, devicePublicKey: base64(publicKey), keyAlias: KEY_ALIAS }]
    }
    await this.adb(['shell', '-T', `run-as ${APP} sh -c 'umask 077; mkdir -p no_backup/mousse-groups; cat > no_backup/mousse-groups/profile.json'`], { input: JSON.stringify(profile) })
    this.port = server.port
    await this.connect()
  }

  /** The phone's own loopback reaches the server's port on this computer, or no longer does. */
  connect() {
    return this.adb(['reverse', `tcp:${this.port}`, `tcp:${this.port}`])
  }
  disconnect() {
    return this.adb(['reverse', '--remove', `tcp:${this.port}`])
  }

  async screen() {
    return readScreen(await this.adb(['exec-out', 'uiautomator', 'dump', '/dev/tty'], { timeout: 20_000 }))
  }
  async tap(name, ms = 30_000) {
    const { x, y } = await until(`"${name}" is on the phone`, ms, async () => (await this.screen()).findLast((node) => node.name === name && node.enabled))
    await this.shell(`input tap ${x} ${y}`)
  }

  async openApp() {
    await this.shell(`am start -W -n ${APP}/.MainActivity`)
  }
  closeApp() {
    return this.shell(`am force-stop ${APP}`)
  }

  async openChannel(channel) {
    await this.tap('Open Groups')
    await this.tap('Open #' + channel)
    await until('the channel opens on the phone', 30_000, () => this.transcript())
  }
  /** Leaves the channel and opens it again: how a person on a private server sees what is new. */
  async reopenChannel(channel) {
    await this.tap('Back')
    await this.tap('Open #' + channel)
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

  /** Ends the emulator this run started, as its parent and never through adb: a name there may be another's by now. */
  async stop() {
    await this.process?.stop(20_000)
  }
}

export function findSdk() {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(process.env.HOME ?? '', 'Android/Sdk')
  for (const file of ['platform-tools/adb', 'emulator/emulator']) if (!existsSync(join(sdk, file))) throw new Missing(`${file} was not found in the Android SDK (${sdk}). Set ANDROID_HOME`)
  return sdk
}

// The real built desktop app, headless, used through its own window: real pointer and keyboard events in, what the
// chat shows out.
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Failed, own, plainEnv, until, within } from './lib.mjs'

const root = resolve(import.meta.dirname, '../..')
const electron = join(root, 'node_modules/electron/dist/electron')
const ENTRY = 'scripts/groups-bench/desktop-main.mjs'
// What that entry imports.
const CONSENT = 'scripts/groups-bench/consent.mjs'

// What the open chat shows, read from the page. Only rows a person can see count. A row names its sender when it starts
// a run of theirs; `sender` is carried over the rest of the run, as a reader does. `waiting`: it shows the clock of a
// message on its way, or that it was not sent, which `says` has in the app's words. `id` is the message's ID as the app
// knows it, and `row` the app's own name for the row, which has to stay the same while the message is on its way.
const TRANSCRIPT = `(() => {
  const log = document.querySelector('[role="log"].group-transcript')
  if (!log || log.getAttribute('aria-busy') === 'true') return null
  const box = log.getBoundingClientRect()
  let sender
  return [...log.querySelectorAll('article[data-message-id]')].map((row) => {
    sender = row.querySelector('.group-row-by strong')?.textContent ?? sender
    const words = row.querySelector('.group-message-text')
    const at = words.getBoundingClientRect()
    return { id: row.dataset.messageId, row: row.dataset.row, says: row.querySelector('[role="alert"]')?.innerText.split(' ·')[0], sender: sender ?? 'nobody named', text: words.innerText, waiting: !!row.querySelector('[aria-label="Sending"], [role="alert"]'),
      visible: words.checkVisibility() && at.height > 0 && at.top >= box.top - 1 && at.bottom <= box.bottom + 1 }
  })
})()`

export class Desktop {
  /**
   * `home`: the run's own folder for this app. Nothing of the person's own Mousse is read or written. `managed`: the
   * debug builds of its networking helper and Groups client, for a managed server instead of a private one. `keyring`:
   * the run's own (keyring.mjs). Without it the app finds none, as on a computer that has none. `net`: `{ helper }`, the
   * debug networking helper for pairing with the phone on a private server, with Mousse Plus turned off. `copy`: a folder
   * for a copy of the built app with another Groups client (`replaceClient`), and not the checkout's own app.
   */
  constructor({ home, log, managed, keyring, net, copy = managed && join(home, 'app') }) {
    this.home = home
    this.managed = managed
    this.root = copy || root
    this.data = join(home, 'mousse')
    this.log = log
    this.store = `--password-store=${keyring ? 'gnome-libsecret' : 'basic'}`
    mkdirSync(join(home, 'tmp'), { recursive: true, mode: 0o700 })
    this.env = {
      ...plainEnv(),
      HOME: home,
      TMPDIR: join(home, 'tmp'),
      MOUSSE_HOME: this.data,
      MOUSSE_ELECTRON_USER_DATA: join(this.data, 'electron'),
      MOUSSE_BROWSER_ROOT: join(this.data, 'browser'),
      MOUSSE_ARTIFACT_ROOT: join(this.data, 'artifacts'),
      MOUSSE_DISABLE_UPDATES: '1',
      // The app must find no desktop session of the person's.
      DBUS_SESSION_BUS_ADDRESS: keyring?.address ?? 'disabled:',
      ...(!keyring && { GROUPS_BENCH_NO_KEYRING: '1' }),
      ...((managed || net) && {
        MOUSSE_NET_HELPER: (managed || net).helper,
        // The helper's key is a file in the run's folder: its keystore is not what is tested here.
        MOUSSE_NET_ENGINE_INSECURE_FILE_KEY: '1',
        MOUSSE_NET_QUIC: '0'
      }),
      // No Mousse Plus at all: pairing on loopback needs none, and the real one must never be asked.
      ...(net && !managed && { MOUSSE_NET_PLUS_URL: 'off' })
    }
  }

  /** Before its first start for a managed server: the Plus it signs in to, and the debug Groups client. */
  usePlus(url) {
    this.env.MOUSSE_NET_PLUS_URL = url
    cpSync(join(root, 'out'), join(this.root, 'out'), { recursive: true })
    this.replaceClient(this.managed.client)
  }

  /**
   * Makes the copy of the built app whole, whose `out` is there already, with the program `client` in the place of its
   * Groups client. The app only starts the client that belongs to its own checkout. Everything else is the same files.
   */
  replaceClient(client) {
    const copy = this.root
    symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'))
    const clients = 'native/spaces-client/target/package/mousse-spaces-client'
    const stamp = 'native/spaces-client/target/package/SPACES_COMMIT'
    for (const [name, from] of [
      ['package.json', join(root, 'package.json')],
      [ENTRY, join(root, ENTRY)],
      [CONSENT, join(root, CONSENT)],
      [clients, client],
      // Only the client of the checkout has one, and it says what that very program can do.
      ...(existsSync(join(root, stamp)) ? [[stamp, join(root, stamp)]] : [])
    ]) {
      mkdirSync(dirname(join(copy, name)), { recursive: true })
      copyFileSync(from, join(copy, name))
    }
  }

  /**
   * The app's background service, started with the program and entry the app itself would use. The app starts it
   * detached, where nobody could account for one that is cut off before it has said it is there. Here it is the bench's
   * own child from its first moment on, and the app finds it running.
   */
  async startService() {
    // Without an address of its own the app would go to the real Mousse Plus.
    if (this.managed && !this.env.MOUSSE_NET_PLUS_URL) throw new Failed('the desktop app was not told of the Plus stand-in')
    let said = ''
    this.service = own(electron, [join(this.root, ENTRY), '--cli', '--ozone-platform=headless', this.store, 'service', 'run', '--home', this.data], { cwd: this.root, env: { ...this.env, MOUSSE_CLI: '1' }, log: (text) => ((said += text), this.log(text)) })
    await until('the desktop service starts', 45_000, () => {
      if (said.includes('MMS running')) return true
      if (!this.service.running()) throw new Failed('the desktop service ended while starting')
    })
  }

  /** One start and stop of the app's service makes its profile. Gives the folder its Groups live in. */
  async makeProfile() {
    await this.startService()
    await this.service.stop(10_000)
    const file = join(this.data, 'installation.json')
    if (!existsSync(file)) throw new Failed('the desktop service made no profile')
    const profile = JSON.parse(readFileSync(file, 'utf8')).profiles[0]
    return join(this.data, profile.rootRelativePath, 'groups')
  }

  async start() {
    await this.startService()
    this.waiting = new Map()
    this.next = 0
    this.app = own(electron, [join(this.root, ENTRY), '--ozone-platform=headless', '--ozone-override-screen-size=1280,860', this.store], {
      cwd: this.root,
      // The app's own switch for a service that somebody else runs: it connects to that one and never starts another.
      env: { ...this.env, MOUSSE_DEV_MANAGED_DAEMON: '1' },
      log: this.log,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    })
    this.app.child.on('message', (reply) => {
      this.waiting.get(reply.id)?.(reply)
      this.waiting.delete(reply.id)
    })
    await until('the desktop window shows the app', 60_000, async () => {
      if (!this.app.running()) throw new Failed('the desktop app ended while starting')
      return (await this.js(`!!document.querySelector('#root')?.children.length`)) || undefined
    })
    await this.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false })
  }

  /** One DevTools command to the window, through the pipe between the bench and its child (desktop-main.mjs). */
  send(method, params = {}) {
    return this.message({ method, params }, method)
  }

  async message(body, what) {
    if (!this.app?.child.connected) throw new Error('the desktop window is not open')
    const id = ++this.next
    const answer = new Promise((done) => this.waiting.set(id, done))
    this.app.child.send({ id, ...body }, () => {})
    const reply = await within(answer, 15_000)
    this.waiting.delete(id)
    if (!reply) throw new Error(`the desktop window did not answer ${what}`)
    if (reply.error) throw new Error(`${what}: ${reply.error}`)
    return reply.result
  }

  /**
   * SIMULATED: the next system confirmation of a Group change, and only that one, is answered with Confirm by the bench's
   * stand-in (consent.mjs). Every other is Cancel. No OS check takes place.
   */
  armConsent() {
    return this.message({ bench: 'consent.arm' }, 'consent.arm')
  }
  disarmConsent() {
    return this.message({ bench: 'consent.disarm' }, 'consent.disarm')
  }
  /** How often the stand-in answered the Group confirmation with Confirm and with Cancel, and whether one is armed. */
  consentAnswers() {
    return this.message({ bench: 'consent.answers' }, 'consent.answers')
  }

  /** One request of the app's own, as its window makes it (`window.mousse.platformRequest`): no screen is read. */
  request(method, params = {}) {
    return this.js(`window.mousse.platformRequest.request(${JSON.stringify(method)}, ${JSON.stringify(params)})`)
  }

  async js(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, returnByValue: true, generatePreview: true, awaitPromise: true })
    if (exceptionDetails) {
      const { exception, text } = exceptionDetails
      // The app rejects with plain objects, which say what was wrong only in their fields.
      const fields = exception?.subtype === 'error' ? [] : (exception?.preview?.properties ?? []).map(({ name, value }) => `${name}: ${value}`)
      throw new Error([exception?.description ?? text, ...fields].join(' '))
    }
    return result.value
  }

  /** Clicks the control with that name, `inside` what this selector names, once it is drawn, still and not covered by anything. */
  async click(label, ms = 20_000, inside = 'body') {
    const spot = `(() => {
      const named = [...document.querySelectorAll(${JSON.stringify(inside)})].flatMap((place) => [...place.querySelectorAll('button,a,textarea,[role="tab"],[role="button"]')]).filter((x) => (x.getAttribute('aria-label') ?? x.textContent.trim()) === ${JSON.stringify(label)} && x.checkVisibility())
      const it = named.at(-1)
      if (!it || it.disabled || it.ariaDisabled === 'true') return null
      const r = it.getBoundingClientRect(), x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2)
      const top = document.elementFromPoint(x, y)
      if (!top || !(it.contains(top) || top.contains(it))) return null
      window.__benchTarget = it
      return { x, y }
    })()`
    // A page can still move after the control held still for one look: a row or field that arrives late pushes it
    // away between that look and the press. The press then lands on something else, or press and release on two
    // different things, which is no click at all. So the click counts only once the control itself got it.
    const arm = `(() => {
      const it = window.__benchTarget
      window.__benchClicked = false
      window.__benchDisarm?.()
      const heard = (event) => { if (it?.contains(event.target)) window.__benchClicked = true }
      window.addEventListener('click', heard, true)
      window.__benchDisarm = () => { window.removeEventListener('click', heard, true); window.__benchDisarm = undefined }
      return !!it
    })()`
    const heard = `(() => { window.__benchDisarm?.(); return window.__benchClicked === true })()`
    let before
    await until(`"${label}" can be clicked on the desktop`, ms, async () => {
      const now = await this.js(spot)
      const still = now && before && now.x === before.x && now.y === before.y
      before = now
      if (!still) return undefined
      const { x, y } = now
      if (!(await this.js(arm))) return undefined
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      for (const type of ['mousePressed', 'mouseReleased']) await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
      if (await this.js(heard)) return true
      before = undefined
      throw new Error(`the click at ${x},${y} reached something else, as the page moved`)
    })
  }

  has(label) {
    return this.js(`[...document.querySelectorAll('button,a,[role="tab"]')].some((x) => (x.getAttribute('aria-label') ?? x.textContent.trim()) === ${JSON.stringify(label)} && x.checkVisibility())`)
  }

  /** From the first window of a new home to the list of chats, as a person gets there. */
  async enter() {
    // The setup screen comes a moment after the window, over what is there already.
    await this.click('Skip setup')
    await until('the setup screen closes on the desktop', 20_000, async () => ((await this.has('Skip setup')) ? undefined : true))
    await this.click('Chats')
  }

  /** Types into the visible text field of that name. */
  async fill(label, text) {
    await until(`"${label}" can be filled in on the desktop`, 30_000, async () => (await this.js(`(() => {
      const field = [...document.querySelectorAll('input[aria-label=${JSON.stringify(label)}]')].find((x) => x.checkVisibility() && !x.disabled)
      field?.focus()
      return !!field && document.activeElement === field
    })()`)) || undefined)
    await this.send('Input.insertText', { text })
  }

  /** What a visible text field holds, or undefined while there is none of that name. */
  field(label) {
    return this.js(`[...document.querySelectorAll('input[aria-label=${JSON.stringify(label)}]')].find((x) => x.checkVisibility())?.value`)
  }

  async press(key, code) {
    for (const type of ['keyDown', 'keyUp']) await this.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code, ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}) })
  }

  /** The person's name in Settings, which is also theirs in a Group they make. */
  async giveName(name) {
    await this.click('Settings')
    await this.fill('What bots call you', name)
    await this.press('Enter', 13)
    await until('the name is saved on the desktop', 10_000, async () => ((await this.field('What bots call you')) === name ? true : undefined))
    await this.click('Back')
  }

  async openChannel(group, channel, ms = 20_000) {
    await until(`${group} is listed on the desktop`, 30_000, async () => ((await this.has('Expand ' + group)) || (await this.has('Collapse ' + group))) || undefined)
    if (await this.has('Expand ' + group)) await this.click('Expand ' + group)
    // Every Group has a #general, so its own part of the list says which one is meant.
    await this.click('Open #' + channel, 20_000, `.groups-tree section[aria-label=${JSON.stringify(group)}]`)
    await until('the channel opens on the desktop', ms, async () => (await this.shows(group, channel)) && ((await this.transcript()) ?? undefined))
  }

  /** Whether the chat that is open names this Group and channel above its messages. */
  async shows(group, channel) {
    const names = await this.js(`[...document.querySelectorAll('.group-conversation .chat-conversation-header > div:not(.group-header-actions) button')].map((x) => x.textContent)`)
    return (names[0] === '#' + channel && names[1] === group) || undefined
  }

  /** Asks again to send the message with these words, which the app says was not sent. */
  retry(row) {
    return this.click('Retry', 10_000, `article[data-row=${JSON.stringify(row)}]`)
  }

  /**
   * The code of the sign-in that this app itself waits for. No window shows it, so it comes from the app's own state,
   * which its service has from its own helper.
   */
  async signInCode() {
    const link = await until('the desktop app waits for its sign-in', 30_000, async () => (await this.js(`window.mousse.platformRequest.request('netEngine.status', {}).then((status) => status.plus?.link ?? null)`)) ?? undefined)
    if (!link.userCode || link.verifyUrl !== this.env.MOUSSE_NET_PLUS_URL + '/link') throw new Failed('the desktop app waits for a sign-in that is not at the Plus stand-in')
    return link.userCode
  }

  /**
   * Makes a Group on Mousse's own server through the app's dialogs. The first time it signs in on the way: `approve` is
   * what the person does on the website with the code of this app's sign-in. Gives the invite link that the app then shows.
   */
  async makeHostedGroup(name, approve) {
    await this.click('Create or Join')
    // The dialog opens on its other side.
    await this.click('Create a Group')
    if (approve) await this.click('Connect to Mousse')
    await this.fill('Group name', name)
    await this.click('Create Group')
    if (approve) {
      await this.click('Continue in browser')
      await approve(await this.signInCode())
    }
    const link = await until('the desktop shows an invite link', 60_000, async () => (await this.field('Invite link')) || undefined)
    await this.click('Done')
    return link
  }

  /** After a restart of an app that was entered before: no setup screen comes any more. */
  async enterAgain() {
    await this.click('Chats')
  }

  /**
   * Makes a Group on a private server through the app's own dialog, as a person who self-hosts does: the server's
   * setup link and code claim creator rights, then the Group is made there by the app's own Groups client.
   */
  async makeServerGroup(name, { link, code }) {
    await this.click('Create or Join')
    await this.click('Create a Group')
    await this.click('selfhost your spaces')
    await this.fill('Setup link', link)
    await this.fill('Setup code', code)
    await this.click('Review server')
    await this.click('Connect', 30_000)
    await this.fill('Group name', name)
    const create = await until('the desktop offers to create the Group on the server', 30_000, async () => (await this.js(`[...document.querySelectorAll('button')].find((x) => x.textContent.trim().startsWith('Create on ') && x.checkVisibility() && !x.disabled)?.textContent.trim() ?? null`)) ?? undefined)
    await this.click(create)
  }

  /** Lets somebody in who asked with the invite link, if the app shows the same code as they see. */
  async letIn(name, comparison) {
    await this.click('Group settings')
    await this.click('People & requests')
    const shown = await until(`the desktop shows that ${name} asks to join`, 30_000, async () => (await this.js(`document.querySelector('.group-request-code')?.textContent`)) || undefined)
    if (shown.replace(/^Code|\s/g, '') !== comparison) throw new Failed('the desktop shows another code than the one who asks to join')
    await this.click('Approve ' + name)
    await until(`the desktop has let ${name} in`, 30_000, async () => ((await this.has('Approve ' + name)) ? undefined : true))
    await this.click('Close Group settings')
  }

  async write(channel, text) {
    await this.click('Message #' + channel)
    await this.send('Input.insertText', { text })
    await until('the words are in the box', 5000, async () => (await this.js(`document.activeElement?.value === ${JSON.stringify(text)}`)) || undefined)
    await this.press('Enter', 13)
  }

  /** The rows of the open chat, or null while none is open. */
  transcript() {
    return this.js(TRANSCRIPT)
  }

  /** Whether the open chat says it lost its server. */
  reconnecting() {
    return this.js(`[...document.querySelectorAll('.group-history-actions [role="status"], .group-history-actions [role="alert"]')].some((x) => x.checkVisibility() && x.textContent.startsWith('Reconnecting'))`)
  }

  async picture(path) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(path, Buffer.from(data, 'base64'))
  }

  /** The app first, which would miss its service. `ms`: how long its window may take, which can ask before it closes. */
  async stop(ms = 10_000) {
    try {
      await this.app?.stop(ms)
    } finally {
      await this.service?.stop(10_000)
    }
  }
}

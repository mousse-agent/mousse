// The real built desktop app, headless, used through its own window: real pointer and keyboard events in, what the
// chat shows out.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Failed, own, plainEnv, run, sleep, until, within } from './lib.mjs'

const root = resolve(import.meta.dirname, '../..')
const electron = join(root, 'node_modules/electron/dist/electron')
const cli = join(root, 'out/cli/index.js')

// What the open chat shows, read from the page. Only rows a person can see count. A row names its sender when it starts
// a run of theirs; `sender` is carried over the rest of the run, as a reader does. `waiting`: it shows the clock of a
// message on its way, or that it was not sent.
const TRANSCRIPT = `(() => {
  const log = document.querySelector('[role="log"].group-transcript')
  if (!log || log.getAttribute('aria-busy') === 'true') return null
  const box = log.getBoundingClientRect()
  let sender
  return [...log.querySelectorAll('article[data-message-id]')].map((row) => {
    const own = row.classList.contains('from-person')
    sender = own ? 'You' : (row.querySelector('.bot-from-name strong')?.textContent ?? (sender === 'You' ? undefined : sender))
    const words = row.querySelector('.group-message-text')
    const at = words.getBoundingClientRect()
    return { sender: sender ?? 'nobody named', text: words.innerText, waiting: !!row.querySelector('[aria-label="Sending"], [role="alert"]'),
      visible: words.checkVisibility() && at.height > 0 && at.top >= box.top - 1 && at.bottom <= box.bottom + 1 }
  })
})()`

export class Desktop {
  /** `home`: the run's own folder for this app. Nothing of the person's own Mousse is read or written. */
  constructor({ home, log, tools = { run } }) {
    this.tools = tools
    this.home = home
    this.data = join(home, 'mousse')
    this.log = log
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
      DBUS_SESSION_BUS_ADDRESS: 'disabled:'
    }
  }

  /** One start and stop of the app's service makes its profile. Gives the folder its Groups live in. */
  async makeProfile() {
    let said = ''
    // In the foreground, so it is the bench's own child from its first moment on.
    this.service = own(process.execPath, [cli, 'service', 'run', '--home', this.data], { env: this.env, log: (text) => ((said += text), this.log(text)) })
    await until('the desktop service starts', 45_000, () => {
      if (said.includes('MMS running')) return true
      if (!this.service.running()) throw new Failed('the desktop service ended while starting')
    })
    await this.service.stop(10_000)
    const file = join(this.data, 'installation.json')
    if (!existsSync(file)) throw new Failed('the desktop service made no profile')
    const profile = JSON.parse(readFileSync(file, 'utf8')).profiles[0]
    return join(this.data, profile.rootRelativePath, 'groups')
  }

  async start() {
    let said = ''
    this.app = own(
      electron,
      [join(root, 'scripts/groups-bench/desktop-main.mjs'), '--ozone-platform=headless', '--ozone-override-screen-size=1280,860', '--password-store=basic', '--remote-debugging-port=0'],
      { cwd: root, env: this.env, log: (text) => ((said += text), this.log(text)) }
    )
    const port = await until('the desktop app starts', 45_000, () => {
      if (!this.app.running()) throw new Failed('the desktop app ended while starting')
      return /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(said)?.[1]
    })
    const page = await until('the desktop window opens', 45_000, async () => {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(2000) })).json()
      return pages.find((target) => target.type === 'page' && target.url.endsWith('/renderer/index.html'))
    })
    this.socket = new WebSocket(page.webSocketDebuggerUrl)
    this.waiting = new Map()
    this.next = 0
    this.socket.onmessage = ({ data }) => {
      const reply = JSON.parse(data)
      this.waiting.get(reply.id)?.(reply)
      this.waiting.delete(reply.id)
    }
    const open = new Promise((done, fail) => {
      this.socket.onopen = () => done(true)
      this.socket.onerror = () => fail(new Failed('the desktop window did not answer'))
    })
    if (!(await within(open, 15_000))) throw new Failed('the desktop window did not answer')
    await this.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false })
    await until('the desktop window shows the app', 45_000, async () => (await this.js(`!!document.querySelector('#root')?.children.length`)) || undefined)
  }

  async send(method, params = {}) {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new Error('the desktop window is not open')
    const id = ++this.next
    const answer = new Promise((done) => this.waiting.set(id, done))
    this.socket.send(JSON.stringify({ id, method, params }))
    const reply = await within(answer, 15_000)
    this.waiting.delete(id)
    if (!reply) throw new Error(`the desktop window did not answer ${method}`)
    if (reply.error) throw new Error(`${method}: ${reply.error.message}`)
    return reply.result
  }

  async js(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }

  /** Clicks the control with that name, once it is drawn, still and not covered by anything. */
  async click(label, ms = 20_000) {
    const spot = `(() => {
      const named = [...document.querySelectorAll('button,a,textarea,[role="tab"],[role="button"]')].filter((x) => (x.getAttribute('aria-label') ?? x.textContent.trim()) === ${JSON.stringify(label)} && x.checkVisibility())
      const it = named.at(-1)
      if (!it || it.disabled) return null
      const r = it.getBoundingClientRect(), x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2)
      const top = document.elementFromPoint(x, y)
      return top && (it.contains(top) || top.contains(it)) ? { x, y } : null
    })()`
    let before
    const { x, y } = await until(`"${label}" can be clicked on the desktop`, ms, async () => {
      const now = await this.js(spot)
      const still = now && before && now.x === before.x && now.y === before.y
      before = now
      return still ? now : undefined
    })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    for (const type of ['mousePressed', 'mouseReleased']) await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
  }

  has(label) {
    return this.js(`[...document.querySelectorAll('button,a,[role="tab"]')].some((x) => (x.getAttribute('aria-label') ?? x.textContent.trim()) === ${JSON.stringify(label)} && x.checkVisibility())`)
  }

  /** From the first window of a new home to the channel, as a person gets there. */
  async openChannel(group, channel) {
    // The setup screen comes a moment after the window, over what is there already.
    await this.click('Skip setup')
    await until('the setup screen closes on the desktop', 20_000, async () => ((await this.has('Skip setup')) ? undefined : true))
    await this.click('Chats')
    await until(`${group} is listed on the desktop`, 30_000, async () => ((await this.has('Expand ' + group)) || (await this.has('Collapse ' + group))) || undefined)
    if (await this.has('Expand ' + group)) await this.click('Expand ' + group)
    await this.click('Open #' + channel)
    await until('the channel opens on the desktop', 20_000, async () => (await this.transcript()) ?? undefined)
  }

  async write(channel, text) {
    await this.click('Message #' + channel)
    await this.send('Input.insertText', { text })
    await until('the words are in the box', 5000, async () => (await this.js(`document.activeElement?.value === ${JSON.stringify(text)}`)) || undefined)
    for (const type of ['keyDown', 'keyUp']) await this.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) })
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

  async stop() {
    this.socket?.close()
    await this.service?.stop(10_000)
    if (!this.app) return
    await this.app.stop(10_000)
    // The app leaves its service running on purpose, as it does for a person who closes the window. It is the only one
    // that can hold this run's own home, and its command line asks that one to stop. An app cut off while it started
    // may have a service that is not there to ask yet, so "not running" is asked twice.
    if (!(await this.stopService())) {
      await sleep(3000)
      await this.stopService()
    }
  }

  /** Whether there was a service to stop in this run's home. Fails when there is one and it does not stop. */
  async stopService() {
    try {
      await this.tools.run(process.execPath, [cli, 'service', 'stop', '--home', this.data], { env: this.env, timeout: 45_000 })
      return true
    } catch (error) {
      if (error.message.includes('MMS is not running.')) return false
      throw error
    }
  }
}

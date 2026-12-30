import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import electron from 'electron'
import { build } from 'esbuild'
import { expect, it, vi } from 'vitest'
import { STALE_PAGE_SCALE_FEATURE } from '../src/shared/chromiumSwitches'
import { OFF_THE_DESKTOP } from './support/offTheDesktop'

/** What the app itself starts with (`src/main/index.ts`). */
const AS_THE_APP = `--disable-features=${STALE_PAGE_SCALE_FEATURE}`

/** Bundles a fixture and runs it in real Electron once per phase. */
async function runFixture(entry: string, phases: string[], timeout = 15000, extra: string[] = []): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'mousse-native-tabs-'))
  try {
    const outfile = join(directory, 'main.cjs')
    await build({ entryPoints: [entry], outfile, bundle: true, platform: 'node', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, TEST_BROWSER_HOME: directory }
    delete env.ELECTRON_RUN_AS_NODE
    for (const phase of phases) {
      const run = spawnSync(electron as unknown as string, [outfile, phase, ...OFF_THE_DESKTOP, AS_THE_APP, ...extra], { env, timeout, killSignal: 'SIGKILL', encoding: 'utf8' })
      // What it wrote, also when it was killed at the time limit.
      if (run.status !== 0) throw new Error(`${entry} ${phase}: ${run.error?.message ?? `exit ${run.status ?? run.signal}`}\n${run.stderr}`)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

it('keeps live tabs independent across remote input, panel reload, another window and close', async () => {
  await runFixture('tests/fixtures/native-tabs/main.ts', ['open', 'restart'])
}, 35000)

it('scopes the panel to the bound profile and thread, and shows one live tab at a time', async () => {
  await runFixture('tests/fixtures/native-tabs/host.ts', ['run'])
}, 20000)

it('opens links in tabs, offers a page menu and hands picked elements to the chat, never on a page someone else controls', async () => {
  await runFixture('tests/fixtures/native-tabs/browsing.ts', ['run'])
}, 20000)

it('opens a live native page through MMS before there is any desktop window', async () => {
  const { MousseMainService } = await import('../src/mms/MousseMainService')
  const { MmsProtocolServer } = await import('../src/mms/protocol/server')
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const { randomUUID } = await import('node:crypto')
  const { default: sharp } = await import('sharp')
  const root = mkdtempSync(join(tmpdir(), 'native-host-'))
  const homeDir = join(root, 'home')
  const mms = await MousseMainService.create({ homeDir, repoRoot: root, headless: true })
  const ownerToken = randomUUID()
  const server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
  const site = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end('<title>Background document</title><style>html,body{margin:0;width:100%;height:100%;background:#e02020}</style>')
  })
  try {
    site.listen(0, '127.0.0.1')
    await once(site, 'listening')
    const address = site.address()
    if (!address || typeof address === 'string') throw new Error('Missing fixture address')
    const url = 'http://127.0.0.1:' + address.port + '/'
    const thread = mms.threads.createThread('Before desktop startup')
    const otherThread = mms.threads.createThread('Mismatched thread')
    const outfile = join(root, 'background.cjs')
    await build({ entryPoints: ['tests/fixtures/native-tabs/background.ts'], outfile, bundle: true, platform: 'node', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, TEST_BROWSER_HOME: join(root, 'electron'), TEST_OWNER: ownerToken,
      TEST_ENDPOINT: await server.start(), TEST_PROFILE: mms.getInstallationHost()!.getDefaultProfileId() }
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(electron as unknown as string, [outfile, ...OFF_THE_DESKTOP], { env, timeout: 15000, killSignal: 'SIGKILL' })
    const closed = once(child, 'close')
    let stderr = ''
    child.stderr.on('data', data => { stderr += data })
    try {
      await vi.waitFor(() => expect(mms.browserHost.attached, stderr).toBe(true), { timeout: 8000 })
      await expect(mms.browserHost.whenReconciled()).resolves.toEqual([])
      const tab = await mms.browserHost.openTab(thread.id, { openedBy: 'agent', url })
      await vi.waitFor(async () => {
        expect(await mms.browserHost.listTabs()).toMatchObject([{ id: tab.id, threadId: thread.id, url, title: 'Background document', loading: false }])
      }, { timeout: 4000 })

      // Request a single fresh frame on demand and verify the actual rendered page's red pixels.
      await vi.waitFor(async () => {
        const frame = await mms.browserHost.captureFrame(thread.id, tab.id)
        expect(frame.tabId).toBe(tab.id)
        expect(frame.threadId).toBe(thread.id)
        expect(frame.mimeType).toBe('image/jpeg')
        expect(Number.isSafeInteger(frame.documentVersion) && frame.documentVersion >= 1).toBe(true)
        const bytes = Buffer.from(frame.data, 'base64')
        const meta = await sharp(bytes).metadata()
        expect(meta.format).toBe('jpeg')
        expect(meta.width).toBe(frame.width)
        expect(meta.height).toBe(frame.height)
        const pixel = await sharp(bytes).resize(1, 1).raw().toBuffer()
        expect(pixel[0]).toBeGreaterThan(200)
        expect(pixel[1]).toBeLessThan(60)
        expect(pixel[2]).toBeLessThan(60)
      }, { timeout: 5000 })

      // A different authorized thread in the same profile cannot capture this tab.
      await expect(mms.browserHost.captureFrame(otherThread.id, tab.id)).rejects.toMatchObject({
        code: 'unauthorized_thread'
      })
    } finally {
      if (child.stdin.writable) child.stdin.end('stop')
      const [code] = await closed
      expect(code, stderr).toBe(0)
    }
  } finally {
    site.close()
    await server.stop()
    await mms.stop()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 30000)

it('delivers typed click, text, key, and wheel input to a hidden tab while preserving the mounted panel’s active field and fencing stale/wrong tabs', async () => {
  const { MousseMainService } = await import('../src/mms/MousseMainService')
  const { MmsProtocolServer } = await import('../src/mms/protocol/server')
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const { randomUUID } = await import('node:crypto')
  const root = mkdtempSync(join(tmpdir(), 'native-input-'))
  const homeDir = join(root, 'home')
  const mms = await MousseMainService.create({ homeDir, repoRoot: root, headless: true })
  const ownerToken = randomUUID()
  const server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
  const site = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html')
    if (req.url === '/next') {
      res.end('<title>next-page</title><div>Arrived</div>')
      return
    }
    res.end(`<!doctype html><style>
      html,body{margin:0;padding:0;height:3000px}
      #form{position:fixed;left:0;top:0;width:400px;height:120px}
      #box{width:400px;height:120px;font-size:24px;box-sizing:border-box}
      #next{position:fixed;left:500px;top:0;width:240px;height:120px;display:block;background:#eef}
    </style>
    <form id="form"><input id="box" autocomplete="off"><button type="submit" style="display:none">Go</button></form>
    <a id="next" href="/next">Next</a>
    <script>
      const state = { clicked: 0, value: '', keys: [], submits: 0, scrollY: 0 };
      const sync = () => { document.title = JSON.stringify(state); };
      box.addEventListener('click', () => { state.clicked++; sync(); });
      box.addEventListener('input', () => { state.value = box.value; sync(); });
      box.addEventListener('keydown', (e) => { state.keys.push(e.key); sync(); });
      form.addEventListener('submit', (e) => { e.preventDefault(); state.submits++; sync(); });
      window.addEventListener('scroll', () => { state.scrollY = Math.round(window.scrollY); sync(); });
      sync();
    </script>`)
  })
  try {
    site.listen(0, '127.0.0.1')
    await once(site, 'listening')
    const address = site.address()
    if (!address || typeof address === 'string') throw new Error('Missing fixture address')
    const url = 'http://127.0.0.1:' + address.port + '/'
    const desktopThread = mms.threads.createThread('Desktop tab A')
    const hiddenThread = mms.threads.createThread('Hidden tab B')
    const otherThread = mms.threads.createThread('Other thread')
    const outfile = join(root, 'input.cjs')
    await build({ entryPoints: ['tests/fixtures/native-tabs/input.ts'], outfile, bundle: true, platform: 'node', external: ['electron'] })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TEST_BROWSER_HOME: join(root, 'electron'),
      TEST_OWNER: ownerToken,
      TEST_ENDPOINT: await server.start(),
      TEST_PROFILE: mms.getInstallationHost()!.getDefaultProfileId(),
      TEST_DESKTOP_THREAD: desktopThread.id,
      TEST_URL: url
    }
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(electron as unknown as string, [outfile, ...OFF_THE_DESKTOP], { env, timeout: 20000, killSignal: 'SIGKILL' })
    const closed = once(child, 'close')
    let stderr = ''
    child.stderr.on('data', data => { stderr += data })

    const readTab = async (tabId: string) => {
      const tabs = await mms.browserHost.listTabs()
      const found = tabs.find(t => t.id === tabId)
      if (!found) throw new Error('Tab missing')
      return found
    }

    try {
      await vi.waitFor(() => expect(mms.browserHost.attached, stderr).toBe(true), { timeout: 8000 })
      const initial = await mms.browserHost.whenReconciled()
      expect(initial).toHaveLength(1)
      expect(initial[0]?.threadId).toBe(desktopThread.id)

      const agent = mms.agentBrowser
      const caller = { runId: 'test-agent', threadId: hiddenThread.id }
      const signal = new AbortController().signal
      const { tab: hiddenTab } = await agent.open(caller, url, { signal })
      let version = 0
      await vi.waitFor(async () => {
        const live = await readTab(hiddenTab.id)
        expect(live.url).toBe(url)
        expect(live.loading).toBe(false)
        expect(JSON.parse(live.title)).toMatchObject({ clicked: 0, value: '' })
        version = live.documentVersion
      }, { timeout: 5000 })

      // A newer tab must not displace the agent's target for a remote viewer.
      await mms.browserHost.openTab(hiddenThread.id, { openedBy: 'agent' })
      const { LegacyBotBrowsers } = await import('../src/mms/bridge/remote/legacyBotBrowser')
      const source: import('../src/mms/bridge/remote/legacyBotBrowser').LegacyBotBrowserSource = {
        controls: mms.browserHost.controls,
        list: signal => mms.browserHost.listTabs({ signal }),
        latestTarget: tabs => agent.latestTarget(tabs),
        owns: (_, id) => id === hiddenThread.id,
        capture: (thread, tab, signal) => mms.browserHost.captureFrame(thread, tab, { signal }),
        input: (thread, tab, document, input, signal) => mms.browserHost.sendInput(thread, tab, document, input, { signal }),
        close: (thread, tab, signal) => mms.browserHost.closeTab(thread, tab, { signal })
      }
      const views = new LegacyBotBrowsers({ source: () => source, bot: () => undefined })
      const { RemoteBrowsers } = await import('../src/mms/bridge/routed/remoteBrowsers')
      const { fakeLink } = await import('./netEngine/fakeLink')
      const { Channel } = await import('../src/mms/netEngine/session/transport')
      const there = 'nod_0123456789abcdefghjkmnpqrs' as import('../src/shared/net').NodeId
      const link = fakeLink({ ownerOnCaller: there, callerOnOwner: there, grant: '1', endpoint: 'e' })
      link.inbound.onStream(stream => {
        const channel = new Channel(stream)
        channel.onMessage(views.attach(there, channel))
      })
      const remote = new RemoteBrowsers({
        whose: 'bot',
        computer: (node) => ({ node, name: 'fixture' }),
        open: () => link.outbound.open('mousse.botview'),
        call: (_, row, p) => row === 'bots.browser.hold'
          ? views.hold(there, 'fixture', p.viewId as string, p.request as Parameters<typeof views.hold>[3])
          : views.send(there, 'fixture', p.viewId as string, p.holdId as string, p.inputs as Parameters<typeof views.send>[4])
      })
      const picture = await agent.observe(caller, undefined, { mayAct: true, signal })
      expect(picture.actionable).toBe(true)
      await agent.act(caller, undefined, { kind: 'click', x: 100, y: 50 }, signal)
      const { frame } = await remote.view(there, 'fixture', undefined)
      expect(frame?.tabId).toBe(hiddenTab.id)
      const target = { tabId: hiddenTab.id, documentVersion: frame!.documentVersion }
      const taken = await remote.control(there, 'fixture', { ...target, op: 'take', epoch: frame!.control!.epoch })
      expect(taken.held).toBe(true)
      const enter = (text: string) => agent.act(caller, undefined, { kind: 'type', text }, signal)
      await expect(enter('blocked')).rejects.toMatchObject({ code: 'person' })
      await remote.control(there, 'fixture', { ...target, op: 'input', epoch: taken.epoch, input: { kind: 'text', text: 'hello' } })
      await remote.control(there, 'fixture', { ...target, op: 'release', epoch: taken.epoch })
      remote.close()
      await expect(enter('stale')).rejects.toMatchObject({ code: 'observe_first' })
      await agent.observe(caller, undefined, { mayAct: true, signal })
      await enter('!')
      agent.runEnded(caller.runId)
      await mms.browserHost.sendInput(hiddenThread.id, hiddenTab.id, version, { kind: 'key', key: 'Backspace' })
      await mms.browserHost.sendInput(hiddenThread.id, hiddenTab.id, version, { kind: 'key', key: 'Enter' })
      await mms.browserHost.sendInput(hiddenThread.id, hiddenTab.id, version, {
        kind: 'wheel',
        x: 0.5,
        y: 0.5,
        deltaX: 0,
        deltaY: 240
      })

      await vi.waitFor(async () => {
        const live = await readTab(hiddenTab.id)
        const state = JSON.parse(live.title) as { clicked: number; value: string; keys: string[]; submits: number; scrollY: number }
        expect(state.clicked).toBeGreaterThanOrEqual(1)
        expect(state.value).toBe('hello')
        expect(state.keys).toEqual(['Backspace', 'Enter'])
        expect(state.submits).toBe(1)
        expect(state.scrollY).toBeGreaterThanOrEqual(200)
      }, { timeout: 5000 })

      // 2. Wrong thread and wrong tab refusals.
      await expect(
        mms.browserHost.sendInput(otherThread.id, hiddenTab.id, version, { kind: 'text', text: 'nope' })
      ).rejects.toMatchObject({ code: 'unauthorized_thread' })
      await expect(
        mms.browserHost.sendInput(hiddenThread.id, 'no-such-tab', version, { kind: 'text', text: 'nope' })
      ).rejects.toMatchObject({ code: 'unauthorized_thread' })

      // 3. Stale document version refusal before navigation and after clicking link to /next.
      await expect(
        mms.browserHost.sendInput(hiddenThread.id, hiddenTab.id, version + 99, { kind: 'text', text: 'stale' })
      ).rejects.toMatchObject({ code: 'stale_document' })

      // Click the fixed /next link (left: 500..740px on 1024px wide hidden viewport -> x ~ 0.6, y ~ 0.08).
      await mms.browserHost.sendInput(hiddenThread.id, hiddenTab.id, version, { kind: 'click', x: 0.6, y: 0.08 })
      await vi.waitFor(async () => {
        const live = await readTab(hiddenTab.id)
        expect(live.title).toBe('next-page')
        expect(live.documentVersion).toBeGreaterThan(version)
      }, { timeout: 5000 })

      await expect(
        mms.browserHost.sendInput(hiddenThread.id, hiddenTab.id, version, { kind: 'key', key: 'Enter' })
      ).rejects.toMatchObject({ code: 'stale_document' })
    } finally {
      if (child.stdin.writable) child.stdin.end('stop')
      const [code] = await closed
      expect(code, stderr).toBe(0)
    }
  } finally {
    site.close()
    await server.stop()
    await mms.stop()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 30000)

// Exercise actual window hit testing only on a private virtual display, never on a developer's desktop.
const desktopInput = process.platform === 'linux' && ['Xvfb', 'xvfb-run', 'xauth', 'python3'].every(
  tool => spawnSync('which', [tool], { stdio: 'ignore' }).status === 0
)
function launchInXvfb(binary: string, outfile: string, env: NodeJS.ProcessEnv) {
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  return spawn('xvfb-run', ['-a', binary, '--ozone-platform=x11', AS_THE_APP, outfile], { env, timeout: 30000, killSignal: 'SIGTERM' })
}

it.skipIf(!desktopInput)('leaves the keyboard in the message box while an agent opens pages beside it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'native-composer-'))
  try {
    const outfile = join(root, 'composer.cjs')
    await build({ entryPoints: ['tests/fixtures/native-tabs/composer.ts'], outfile, bundle: true, platform: 'node', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, TEST_BROWSER_HOME: join(root, 'electron') }
    delete env.ELECTRON_RUN_AS_NODE
    const child = launchInXvfb(electron as unknown as string, outfile, env)
    let said = ''
    child.stdout.on('data', (data) => { said += data })
    child.stderr.on('data', (data) => { said += data })
    const code = await new Promise((resolve) => child.once('close', resolve))
    expect(code, said).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 35000)

it.skipIf(!desktopInput)('blocks the desktop page while the agent or another device holds it, until a person there takes it over and hands it back', async () => {
  const { MousseMainService } = await import('../src/mms/MousseMainService')
  const { MmsProtocolServer } = await import('../src/mms/protocol/server')
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const { randomUUID } = await import('node:crypto')
  const { createInterface } = await import('node:readline')
  const root = mkdtempSync(join(tmpdir(), 'native-takeover-'))
  const homeDir = join(root, 'home')
  const mms = await MousseMainService.create({ homeDir, repoRoot: root, headless: true })
  const ownerToken = randomUUID()
  const server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
  const site = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end('<title>clicks:0</title><style>html,body{margin:0;height:100%}#box{position:fixed;left:0;top:0;width:100px;height:30px}</style>' +
      '<input id="box"><script>let n=0;addEventListener("mousedown",()=>{document.title="clicks:"+(++n)});' +
      'box.addEventListener("input",()=>{document.title="typed:"+box.value})</script>')
  })
  try {
    site.listen(0, '127.0.0.1')
    await once(site, 'listening')
    const address = site.address()
    if (!address || typeof address === 'string') throw new Error('Missing fixture address')
    const url = 'http://127.0.0.1:' + address.port + '/'
    const thread = mms.threads.createThread('Takeover')
    const outfile = join(root, 'takeover.cjs')
    await build({ entryPoints: ['tests/fixtures/native-tabs/takeover.ts'], outfile, bundle: true, platform: 'node', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, TEST_BROWSER_HOME: join(root, 'electron'), TEST_OWNER: ownerToken,
      TEST_ENDPOINT: await server.start(), TEST_PROFILE: mms.getInstallationHost()!.getDefaultProfileId(),
      TEST_FIXTURES: join(process.cwd(), 'tests/fixtures/native-tabs') }
    delete env.ELECTRON_RUN_AS_NODE
    // On the command line: the switch set from a script comes too late for the platform choice.
    const child = launchInXvfb(electron as unknown as string, outfile, env)
    const closed = once(child, 'close')
    let stderr = ''
    child.stderr.on('data', (data) => { stderr += data })
    const replies = new Map<number, (reply: { ok: boolean; result?: any; error?: string }) => void>()
    createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const reply = JSON.parse(line) as { id: number }
        replies.get(reply.id)?.(reply as never)
      } catch {
        // Not a reply: Electron's own output.
      }
    })
    let next = 0
    const ask = (op: string, input: Record<string, unknown> = {}) => new Promise<{ ok: boolean; result?: any; error?: string }>((resolve) => {
      const id = ++next
      replies.set(id, resolve)
      child.stdin.write(JSON.stringify({ id, op, ...input }) + '\n')
    })
    const desk = async (op: string, input: Record<string, unknown> = {}) => {
      const reply = await ask(op, input)
      if (!reply.ok) throw new Error(`${op}: ${reply.error}\n${stderr}`)
      return reply.result
    }
    try {
      await vi.waitFor(() => expect(mms.browserHost.attached, stderr).toBe(true), { timeout: 8000 })
      // A person's own tab nobody controls takes their clicks at once, and the first makes it theirs until they hand it back.
      const mine = mms.threads.createThread('Desktop browsing')
      const opened = await desk('open', { threadId: mine.id })
      const mineAt = { threadId: mine.id, tabId: opened.selectedId }
      await desk('navigate', { ...mineAt, url })
      await vi.waitFor(async () => expect((await desk('view', mineAt)).title).toBe('clicks:0'), { timeout: 5000 })
      await desk('place', { threadId: mine.id })
      expect(await desk('click', mineAt)).toMatchObject({ control: { holder: 'you' }, locked: false, title: 'clicks:1' })
      const agent = mms.agentBrowser
      const caller = { runId: 'run-takeover', threadId: thread.id }
      const signal = new AbortController().signal
      const { tab } = await agent.open(caller, url, { signal })
      const at = { threadId: thread.id, tabId: tab.id }
      await vi.waitFor(async () => expect((await mms.browserHost.listTabs()).find((t) => t.id === tab.id)?.title).toBe('clicks:0'), { timeout: 5000 })

      // Watching the agent's tab grants nothing: the desktop page is under a shield, and a person's click there is dropped.
      await desk('place', { threadId: thread.id })
      await vi.waitFor(async () => expect(await desk('view', at)).toMatchObject({ control: { holder: 'agent' }, locked: true, shieldOnTop: true }), { timeout: 3000 })
      expect((await desk('view', at)).shieldBounds).toEqual({ x: 0, y: 0, width: 600, height: 400 })
      expect((await desk('click', at)).title).toBe('clicks:0')
      // The shield takes the keyboard from the page.
      await desk('focusPage', at)
      await vi.waitFor(async () => expect((await desk('view', at)).pageFocused).toBe(false), { timeout: 2000 })
      expect(await ask('navigate', { ...at, url: url + 'away' })).toMatchObject({ ok: false, error: expect.stringMatching(/Take over/) })
      // The agent's own input still reaches the page through it, typing included while the shield has the keyboard.
      await agent.observe(caller, undefined, { mayAct: true, signal })
      await agent.act(caller, undefined, { kind: 'click', x: 10, y: 10 }, signal)
      await vi.waitFor(async () => expect((await desk('view', at)).title).toBe('clicks:1'), { timeout: 3000 })
      await agent.act(caller, undefined, { kind: 'type', text: 'hi' }, signal)
      await vi.waitFor(async () => expect((await desk('view', at)).title).toBe('typed:hi'), { timeout: 3000 })
      expect((await desk('view', at)).pageFocused).toBe(false)

      // A person at the desktop takes over: the page is theirs and the agent is held off.
      expect(await desk('control', { ...at, action: 'take' })).toMatchObject({ controls: { [tab.id]: { holder: 'you' } } })
      expect(await desk('view', at)).toMatchObject({ locked: false, shieldOnTop: false })
      expect((await desk('click', at)).title).toBe('clicks:2')
      await expect(agent.act(caller, undefined, { kind: 'click', x: 10, y: 10 }, signal)).rejects.toMatchObject({ code: 'person' })
      // A hand-back naming an epoch this window no longer shows is refused, and changes nothing.
      const held = (await desk('view', at)).control.epoch
      expect(await ask('control', { ...at, action: 'release', epoch: held - 1 })).toMatchObject({ ok: false, error: expect.stringMatching(/changed/) })
      expect((await desk('view', at)).control).toEqual({ holder: 'you', epoch: held })

      // Hand back: the shield returns, and the agent looks again before it acts.
      await desk('control', { ...at, action: 'release' })
      expect(await desk('view', at)).toMatchObject({ control: { holder: 'agent' }, locked: true, shieldOnTop: true })
      await expect(agent.act(caller, undefined, { kind: 'click', x: 10, y: 10 }, signal)).rejects.toMatchObject({ code: 'observe_first' })
      await agent.observe(caller, undefined, { mayAct: true, signal })
      await agent.act(caller, undefined, { kind: 'click', x: 10, y: 10 }, signal)
      await vi.waitFor(async () => expect((await desk('view', at)).title).toBe('clicks:3'), { timeout: 3000 })
      // Where the panel moves the page, its shield goes too.
      const moved = { x: 100, y: 420, width: 320, height: 160 }
      await desk('place', { threadId: thread.id, bounds: moved })
      expect(await desk('view', at)).toMatchObject({ locked: true, shieldOnTop: true, shieldBounds: moved })
      await desk('place', { threadId: thread.id })
      expect(await desk('view', at)).toMatchObject({ locked: true, shieldOnTop: true, shieldBounds: { x: 0, y: 0, width: 600, height: 400 } })

      // The person takes over again and their window page goes away: the run stays paused and the page stays shielded.
      await desk('control', { ...at, action: 'take' })
      await desk('reload')
      await desk('place', { threadId: thread.id })
      await vi.waitFor(async () => expect(await desk('view', at)).toMatchObject({ control: { holder: 'paused' }, locked: true }), { timeout: 3000 })
      expect((await agent.observe(caller, undefined, { mayAct: true, signal })).actionable).toBe(false)
      expect((await desk('click', at)).title).toBe('clicks:3')

      // The run ends: nobody holds the tab, and the desktop browses it freely again.
      agent.runEnded(caller.runId)
      await vi.waitFor(async () => expect(await desk('view', at)).toMatchObject({ control: null, locked: false, shieldOnTop: false }), { timeout: 3000 })
      // A late status from the old run must not bring the shield back.
      expect(await desk('delayedControl', { ...at, epoch: held })).toMatchObject({ control: null, locked: false })
      expect((await desk('click', at)).title).toBe('clicks:4')
    } finally {
      if (child.stdin.writable) child.stdin.end(JSON.stringify({ op: 'stop' }) + '\n')
      const [code] = await closed
      expect(code, stderr).toBe(0)
    }
  } finally {
    site.close()
    await server.stop()
    await mms.stop()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 45000)

it('shows someone elsewhere the whole page and nothing else, and a tap lands where it was in the picture, wherever the tab is and whatever the page\'s size and zoom', async () => {
  // The panel's screen has another scale than the hidden window, as on any Wayland desktop that is not at 1.
  await runFixture('tests/fixtures/native-tabs/phoneView.ts', ['run'], 60000,
    ['--screen-info={1280x900}{1280,0 1600x1125 devicePixelRatio=1.25}'])
}, 75000)

it('gives a picture of a page after its first ones were cancelled', async () => {
  // Not every start lost it: about four in ten, on no display.
  await runFixture('tests/fixtures/native-tabs/firstPicture.ts', ['1', '2', '3', '4', '5', '6'])
}, 95000)

it('exits without an error while a tab is in a panel, by a quit and at once', async () => {
  await runFixture('tests/fixtures/native-tabs/exit.ts', ['quit', 'at once'], 10000)
}, 25000)

it('reads only the kind of the focused field, raises its generation on each change, and refuses text typed for a stale one', async () => {
  await runFixture('tests/fixtures/native-tabs/focus.ts', ['run'])
}, 20000)

it('never saves a download or picks a device, keeps a closed tab closed, keeps a page that asks to stay, limits what pages open and erases a gone bot\'s or thread\'s data', async () => {
  await runFixture('tests/fixtures/native-tabs/guards.ts', ['run'])
}, 40000)

it('reads bounded visible page text and what its fields hold in an isolated world, and reports pending slow navigation separately', async () => {
  const { MousseMainService } = await import('../src/mms/MousseMainService')
  const { MmsProtocolServer } = await import('../src/mms/protocol/server')
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const { randomUUID } = await import('node:crypto')
  const { BROWSER_HOST_MAX_PAGE_TEXT_CHARS, BROWSER_HOST_MAX_TITLE_LENGTH } = await import('../src/shared/browserHostTransport')
  const root = mkdtempSync(join(tmpdir(), 'native-observe-'))
  const homeDir = join(root, 'home')
  const mms = await MousseMainService.create({ homeDir, repoRoot: root, headless: true })
  const ownerToken = randomUUID()
  const server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
  let slowRes: import('node:http').ServerResponse | undefined
  const site = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html')
    if (req.url === '/slow') {
      slowRes = res
      return
    }
    if (req.url === '/long') {
      res.end(`<title>${'T'.repeat(BROWSER_HOST_MAX_TITLE_LENGTH + 200)}</title><p>${'A'.repeat(BROWSER_HOST_MAX_PAGE_TEXT_CHARS + 1200)}</p>`)
      return
    }
    if (req.url === '/details') {
      res.end(`<!doctype html>
        <title>Details</title>
        <style>html,body{margin:0} details{position:fixed;left:0;top:0;width:240px} summary{height:40px;line-height:40px}</style>
        <details><summary>First summary</summary><summary>Second summary</summary><p>Details revealed body</p></details>`)
      return
    }
    res.end(`<!doctype html>
      <title>Secret test</title>
      <style>body{font-family:sans-serif} .gone{display:none} .inv{visibility:hidden} .zero{opacity:0}</style>
      <h1>Dashboard</h1>
      <p>Visible summary line</p>
      <label for="pw">Password label</label>
      <input id="pw" type="password" value="pw-secret-999">
      <input id="txt" type="text" value="text-secret-888">
      <input id="mail" type="email" value="email-secret@example.test">
      <textarea id="note">textarea-secret-777
  second  line</textarea>
      <select id="sel"><option>Other size</option><option selected label="Shown size">select-secret-666</option></select>
      <div contenteditable="true">editable-secret-555</div>
      <label><input type="checkbox" checked>Gift wrap</label><label><input type="checkbox">Insurance</label>
      <input type="hidden" value="hidden-input-secret"><input class="gone" value="display-none-input-secret">
      <div class="gone">display-none-secret</div>
      <div class="inv">visibility-hidden-secret</div>
      <div class="zero">opacity-zero-secret</div>
      <div hidden>hidden-attr-secret</div>
      <span aria-hidden="true">aria-hidden-secret</span>
      <script>const scriptSecret = "script-secret-444"</script>
      <button type="button">Continue</button>`)
  })
  try {
    site.listen(0, '127.0.0.1')
    await once(site, 'listening')
    const address = site.address()
    if (!address || typeof address === 'string') throw new Error('Missing fixture address')
    const base = 'http://127.0.0.1:' + address.port
    const thread = mms.threads.createThread('Observe text')
    const outfile = join(root, 'background.cjs')
    await build({ entryPoints: ['tests/fixtures/native-tabs/background.ts'], outfile, bundle: true, platform: 'node', external: ['electron'] })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TEST_BROWSER_HOME: join(root, 'electron'),
      TEST_OWNER: ownerToken,
      TEST_ENDPOINT: await server.start(),
      TEST_PROFILE: mms.getInstallationHost()!.getDefaultProfileId()
    }
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(electron as unknown as string, [outfile, ...OFF_THE_DESKTOP], { env, timeout: 25000, killSignal: 'SIGKILL' })
    const closed = once(child, 'close')
    let stderr = ''
    child.stderr.on('data', data => { stderr += data })
    try {
      await vi.waitFor(() => expect(mms.browserHost.attached, stderr).toBe(true), { timeout: 8000 })
      const tab = await mms.browserHost.openTab(thread.id, { openedBy: 'agent', url: `${base}/` })
      await vi.waitFor(async () => {
        const listed = await mms.browserHost.listTabs()
        expect(listed).toMatchObject([{ id: tab.id, url: `${base}/`, loading: false }])
      }, { timeout: 5000 })

      const page = await mms.browserHost.readPage(thread.id, tab.id)
      const remoteFrame = await mms.browserHost.captureFrame(thread.id, tab.id)
      expect(remoteFrame.text).toBeUndefined()
      expect(remoteFrame.loading).toBeUndefined()
      expect(remoteFrame.url).toBeUndefined()
      expect(remoteFrame.title).toBeUndefined()
      const observedFrame = await mms.browserHost.captureFrame(thread.id, tab.id, { observe: true })
      expect(observedFrame.documentVersion).toBe(page.documentVersion)
      expect(observedFrame.url).toBe(`${base}/`)
      expect(observedFrame.title).toBe('Secret test')
      expect(observedFrame.text).toContain('Dashboard')
      expect(observedFrame.loading).toBe(false)
      expect(page.text).toContain('Dashboard')
      expect(page.text).toContain('Visible summary line')
      expect(page.text).toContain('Password label')
      expect(page.text).toContain('Continue')
      expect(page.text).toContain('Password label [pw-secret-999] [text-secret-888] [email-secret@example.test] [textarea-secret-777\n  second  line] [Shown size]\neditable-secret-555\n[x] Gift wrap')
      expect(page.text).toContain('[ ] Insurance')
      for (const secret of [
        'Other size',
        'select-secret-666',
        'hidden-input-secret',
        'display-none-input-secret',
        'display-none-secret',
        'visibility-hidden-secret',
        'opacity-zero-secret',
        'hidden-attr-secret',
        'aria-hidden-secret',
        'script-secret-444'
      ]) {
        expect(page.text, secret).not.toContain(secret)
      }

      // Closed <details> keeps only its first <summary>, and opening reveals its body.
      const detailsTab = await mms.browserHost.openTab(thread.id, { openedBy: 'agent', url: `${base}/details` })
      await vi.waitFor(async () => {
        expect((await mms.browserHost.listTabs()).find((entry) => entry.id === detailsTab.id)?.loading).toBe(false)
      }, { timeout: 5000 })
      const closedDetails = await mms.browserHost.readPage(thread.id, detailsTab.id)
      expect(closedDetails.text).toContain('First summary')
      expect(closedDetails.text).not.toContain('Second summary')
      expect(closedDetails.text).not.toContain('Details revealed body')
      await mms.browserHost.sendInput(thread.id, detailsTab.id, closedDetails.documentVersion, { kind: 'click', x: 0.1, y: 0.05 })
      await vi.waitFor(async () => {
        const openedDetails = await mms.browserHost.readPage(thread.id, detailsTab.id)
        expect(openedDetails.text).toContain('First summary')
        expect(openedDetails.text).toContain('Second summary')
        expect(openedDetails.text).toContain('Details revealed body')
      }, { timeout: 5000 })

      // Truncation bound is enforced.
      const longTab = await mms.browserHost.openTab(thread.id, { openedBy: 'agent', url: `${base}/long` })
      await vi.waitFor(async () => {
        expect((await mms.browserHost.listTabs()).find((entry) => entry.id === longTab.id)?.loading).toBe(false)
      }, { timeout: 5000 })
      const longPage = await mms.browserHost.readPage(thread.id, longTab.id)
      expect(longPage.text.length).toBe(BROWSER_HOST_MAX_PAGE_TEXT_CHARS)
      expect(longPage.textTruncated).toBe(true)
      expect(longPage.title.length).toBe(BROWSER_HOST_MAX_TITLE_LENGTH)
      const longFrame = await mms.browserHost.captureFrame(thread.id, longTab.id, { observe: true })
      expect(longFrame.title?.length).toBe(BROWSER_HOST_MAX_TITLE_LENGTH)

      // Slow navigation reports pendingUrl separately from committed url within the bounded wait.
      await mms.browserHost.navigate(thread.id, tab.id, page.documentVersion, { url: `${base}/slow` })
      const started = Date.now()
      const pending = await mms.browserHost.readPage(thread.id, tab.id)
      expect(Date.now() - started).toBeLessThan(2000)
      expect(pending.url).toBe(`${base}/`)
      expect(pending.pendingUrl).toBe(`${base}/slow`)
      expect(pending.loading).toBe(true)

      if (slowRes && !slowRes.writableEnded) slowRes.end('<title>Slow ready</title><h1>Slow loaded</h1>')
      await vi.waitFor(async () => {
        const done = await mms.browserHost.readPage(thread.id, tab.id)
        expect(done.url).toBe(`${base}/slow`)
        expect(done.pendingUrl).toBeUndefined()
        expect(done.loading).toBe(false)
        expect(done.text).toContain('Slow loaded')
      }, { timeout: 5000 })
    } finally {
      if (slowRes && !slowRes.writableEnded) slowRes.end()
      if (child.stdin.writable) child.stdin.end('stop')
      const [code] = await closed
      expect(code, stderr).toBe(0)
    }
  } finally {
    site.close()
    await server.stop()
    await mms.stop()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 40000)

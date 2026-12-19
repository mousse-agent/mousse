import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { app, BrowserWindow, type WebContents } from 'electron'
import { NativeBrowserHost, type NativeBrowserCaller } from '../../../src/main/browser/NativeBrowserHost'
import { NativeTabs } from '../../../src/main/browser/NativeTabs'
import { BrowserHostClient } from '../../../src/main/browser/BrowserHostClient'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

// The desktop side of a takeover, driven line by line over stdin by the test that runs MMS. The window is shown (an X11
// window: the test starts Electron with --ozone-platform=x11) so a click sent to it is hit-tested as a person's would be;
// it never moves the real pointer, and the click helper sends nothing to a window of any other process.
runWithoutGpu({ app, BrowserWindow })
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

const BOUNDS = { x: 0, y: 0, width: 600, height: 400 }
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

app.whenReady().then(async () => {
  let tabs!: NativeTabs
  const profile = process.env.TEST_PROFILE!
  if (!process.env.DISPLAY || !process.env.XAUTHORITY?.includes('xvfb-run.')) throw new Error('Requires a private xvfb-run display')
  const main = new BrowserWindow({ show: false, width: 800, height: 600 })
  main.show()
  main.focus()
  await main.loadURL('about:blank')
  let client!: BrowserHostClient
  const host = new NativeBrowserHost({
    window: () => main,
    profileOf: (senderId) => (senderId === main.webContents.id ? profile : null),
    thread: async (_sender, threadId) => ({ id: threadId }),
    createTabs: (events) => (tabs = new NativeTabs(events)),
    control: (_profileId, request) => client.control(request)
  })
  client = new BrowserHostClient({
    homeDir: process.env.TEST_BROWSER_HOME!,
    profileId: profile,
    endpoint: process.env.TEST_ENDPOINT!,
    ownerToken: process.env.TEST_OWNER!,
    handler: host.background
  })
  await client.connect()
  const me = { sender: main.webContents, senderFrame: main.webContents.mainFrame } as NativeBrowserCaller
  const page = (tabId: string): WebContents => tabs.contents(tabId)
  const view = (threadId: string, tabId: string) => {
    const state = host.state(me, threadId)
    const shield = tabs.shieldOf(tabId)
    const top = main.contentView.children.at(-1)
    return {
      control: state.controls?.[tabId] ?? null,
      locked: tabs.isLocked(tabId),
      shieldOnTop: Boolean(shield && top === shield),
      shieldBounds: shield ? shield.getBounds() : null,
      pageFocused: page(tabId).isFocused(),
      title: page(tabId).getTitle()
    }
  }
  const ops: Record<string, (input: Record<string, any>) => Promise<unknown> | unknown> = {
    place: ({ threadId, kind, tabId, bounds }) => host.place(me, { threadId, kind: kind ?? 'panel', bounds: bounds ?? BOUNDS, ...(tabId ? { tabId } : {}) }),
    view: ({ threadId, tabId }) => view(threadId, tabId),
    delayedControl: ({ threadId, tabId, epoch }) => {
      host.background.control!(profile, { tabId, epoch, holder: 'agent' })
      return view(threadId, tabId)
    },
    focusPage: ({ tabId }) => page(tabId).focus(),
    // A person's click in the middle of the shown page, through the window system.
    click: async ({ threadId, tabId }) => {
      // The window's hit areas follow a view change a frame or two later; a person is never faster than this.
      await wait(300)
      const window = main.getNativeWindowHandle().readUInt32LE(0)
      execFileSync('python3', ['-I', join(process.env.TEST_FIXTURES!, 'xclick.py'), String(window), String(process.pid), String(BOUNDS.width / 2), String(BOUNDS.height / 2)])
      await wait(400)
      return view(threadId, tabId)
    },
    control: async ({ threadId, tabId, action, epoch: given }) => {
      const epoch = given ?? host.state(me, threadId).controls?.[tabId]?.epoch ?? 1
      return host.control(me, threadId, tabId, action, epoch)
    },
    navigate: ({ threadId, tabId, url }) => host.navigate(me, threadId, tabId, url),
    open: ({ threadId }) => host.open(me, threadId),
    reload: async () => {
      const loaded = once(main.webContents, 'did-finish-load')
      main.webContents.reload()
      await loaded
    }
  }
  const lines = createInterface({ input: process.stdin })
  for await (const line of lines) {
    const { id, op, ...input } = JSON.parse(line) as { id: number; op: string }
    if (op === 'stop') break
    try {
      const result = await ops[op]!(input)
      process.stdout.write(JSON.stringify({ id, ok: true, result: result ?? null }) + '\n')
    } catch (error) {
      process.stdout.write(JSON.stringify({ id, ok: false, error: error instanceof Error ? error.message : String(error) }) + '\n')
    }
  }
  await client.disconnect()
  host.dispose()
  main.destroy()
  app.exit(0)
}).catch((error) => {
  console.error(error)
  app.exit(1)
})

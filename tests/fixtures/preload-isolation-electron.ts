/** Two hidden windows on two profiles, through the production preload, `registerGuiIpc` and `GuiMmsController`. */
import { app, BrowserWindow } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { runWithoutGpu } from './electronWithoutGpu.mjs'
import { GuiMmsController } from '../../src/main/mms/GuiMmsController'
import { PresentationState } from '../../src/main/mms/PresentationState'
import { registerGuiIpc } from '../../src/main/ipc/registerGuiIpc'
import { WindowRoles } from '../../src/main/windows/windowRoles'
import { getDefaultSettings } from '../../src/shared/settings'

const config = JSON.parse(readFileSync(process.env.MOUSSE_PRELOAD_CONFIG!, 'utf8')) as {
  home: string; endpoint: string; ownerToken: string; preload: string; evidence: string; userData: string; first: string; second: string
}
if (process.platform === 'linux') app.commandLine.appendSwitch('ozone-platform', 'headless')
app.setPath('userData', config.userData)
runWithoutGpu({ app, BrowserWindow })
setTimeout(() => app.exit(2), 40_000).unref()

async function run(): Promise<void> {
  await app.whenReady()
  const gui = new GuiMmsController({ homeDir: config.home, endpointOverride: config.endpoint, ownerTokenOverride: config.ownerToken, disableAutoStart: true, requestTimeoutMs: 10_000 })
  gui.on('error', () => {})
  const roles = new WindowRoles()
  registerGuiIpc({ guiMms: gui, presentation: new PresentationState(), settings: { get: () => getDefaultSettings() } as never, browserView: { init: () => {} } as never, repoRoot: config.home }, roles)
  const open = (): BrowserWindow => new BrowserWindow({ show: false, webPreferences: { preload: config.preload, sandbox: false, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
  const first = open(), second = open()
  const page = <T>(window: BrowserWindow, script: string): Promise<T> => window.webContents.executeJavaScript(script) as Promise<T>
  const request = (window: BrowserWindow, method: string, params: unknown = {}): Promise<{ value?: any; code?: string }> =>
    page(window, `window.mousse.platformRequest.request(${JSON.stringify(method)}, ${JSON.stringify(params)}).then((value) => ({ value }), (error) => ({ code: error.code }))`)
  try {
    await gui.start()
    for (const [window, role, profile] of [[first, 'main', config.first], [second, 'pill', config.second]] as const) {
      await gui.prepareWindow(window.webContents)
      await window.loadURL('data:text/html,<html><body></body></html>')
      roles.register(window, role)
      await page(window, `window.mousse.profiles.bind(${JSON.stringify(profile)})`)
    }
    const exposed = await page(first, `({
      bridge: typeof window.mousse.platformRequest.request === 'function',
      node: typeof window.require !== 'undefined' || typeof window.process !== 'undefined',
      ownerToken: 'ownerToken' in window.mousse
    })`)
    writeFileSync(config.evidence, JSON.stringify({
      exposed,
      first: await request(first, 'agentDefinitions.list'),
      second: await request(second, 'agentDefinitions.list'),
      otherProfile: await request(first, 'agentDefinitions.list', { profileId: config.second }),
      notAllowed: await request(first, 'gui.fixture.notAllowed')
    }), { mode: 0o600 })
  } finally {
    await gui.stop()
    for (const window of [first, second]) if (!window.isDestroyed()) window.destroy()
  }
}
void run().then(() => app.exit(0), (error) => {
  process.stderr.write(String(error?.stack ?? error))
  app.exit(1)
})

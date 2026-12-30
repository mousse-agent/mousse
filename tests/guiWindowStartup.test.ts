import { expect, it, vi } from 'vitest'
import type { ShortcutOverrides } from '../src/shared/commands'

const startup = vi.hoisted(() => {
  let ready!: (value: unknown) => void
  const pending = new Promise(done => { ready = done })
  // A feature someone passed on the command line, which the app must keep.
  const switches = new Map([['enable-features', 'FeatureFromCommandLine']])
  return {
    pending, ready, ipc: false, chrome: null as unknown, windows: [] as Array<any>, controller: null as any, controllers: [] as Array<any>, ipcDeps: null as any, failLoads: 0, switches, featuresWhenReady: undefined as string | undefined,
    // The notification-area icon main makes on Windows.
    tray: { enabled: false, made: [] as Array<{ destroyed: boolean; template: Array<{ label?: string; click?: () => void }> }> },
    stopServiceForQuit: null as any,
    readSettings: undefined as (() => Promise<unknown>) | undefined,
    meetingActive: false,
    registerShortcut: vi.fn((_binding: string, _callback: () => void) => true), unregisterShortcuts: vi.fn(),
    appShortcuts: {} as ShortcutOverrides,
    restartsAt: [] as number[]
  }
})

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  const app = Object.assign(new EventEmitter(), {
    whenReady: () => { startup.featuresWhenReady ??= startup.switches.get('enable-features'); return Promise.resolve() },
    requestSingleInstanceLock: () => true,
    quit: vi.fn(), relaunch: vi.fn(), isPackaged: false, name: 'Mousse', getVersion: () => 'test',
    // The warm start file's folder: none, so the window opens without one.
    getPath: (name: string) => `${process.env.TMP ?? '/tmp'}/mousse-startup-test-${name}-missing`,
    commandLine: {
      hasSwitch: (name: string) => startup.switches.has(name),
      getSwitchValue: (name: string) => startup.switches.get(name) ?? '',
      appendSwitch: (name: string, value = '') => { startup.switches.set(name, value) }
    }
  })
  class BrowserWindow extends EventEmitter {
    readonly #webContents = Object.assign(new EventEmitter(), {
      id: 123, setWindowOpenHandler: vi.fn(), isDestroyed: () => false,
      send: vi.fn(), isLoadingMainFrame: () => false, getZoomFactor: () => 1
    })
    // As in Electron: a destroyed window's webContents cannot be read, also not in its own `closed`.
    get webContents() {
      if (this.destroyed) throw new TypeError('Object has been destroyed')
      return this.#webContents
    }
    readonly close = vi.fn(() => {
      setTimeout(() => { this.destroyed = true; this.emit('closed') }, 1)
    })
    readonly destroy = vi.fn(() => {
      this.destroyed = true
      this.emit('closed')
    })
    readonly loadURL = vi.fn(async (url: string) => {
      if (startup.failLoads > 0) { startup.failLoads--; throw new Error('load failed') }
      expect(startup.ipc).toBe(true)
      expect(startup.chrome).toBe(this)
      expect(url).not.toMatch(/^data:/)
      this.emit('ready-to-show')
      this.#webContents.emit('did-finish-load')
    })
    readonly loadFile = vi.fn(async () => {
      if (startup.failLoads > 0) { startup.failLoads--; throw new Error('load failed') }
      expect(startup.ipc).toBe(true)
      expect(startup.chrome).toBe(this)
      this.emit('ready-to-show')
      this.#webContents.emit('did-finish-load')
    })
    readonly show = vi.fn()
    readonly showInactive = vi.fn(() => { this.visible = true; this.emit('show') })
    readonly hide = vi.fn(() => { this.visible = false; this.emit('hide') })
    readonly focus = vi.fn()
    // Linux window shaping reads bounds and state on attach.
    readonly getBounds = () => ({ x: 0, y: 0, width: 1200, height: 800 })
    readonly setShape = vi.fn()
    readonly setIgnoreMouseEvents = vi.fn()
    readonly setBounds = vi.fn()
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    removeMenu() {}
    setFocusable() {}
    setSkipTaskbar() {}
    private visible = false
    isVisible() { return this.visible }
    readonly isFocused = vi.fn(() => false)
    isMaximized() { return false }
    isMinimized() { return false }
    isFullScreen() { return false }
    constructor(readonly options: unknown) {
      super()
      startup.windows.push(this)
      app.emit('browser-window-created', {}, this)
    }
    destroyed = false
    isDestroyed() { return this.destroyed }
    static getAllWindows() { return startup.windows }
  }
  class Tray {
    destroyed = false
    template: Array<{ label?: string; click?: () => void }> = []
    constructor() { startup.tray.made.push(this) }
    setToolTip() {}
    setContextMenu(menu: { template: Array<{ label?: string; click?: () => void }> }) { this.template = menu.template }
    on() {}
    destroy() { this.destroyed = true }
  }
  const workArea = { x: 0, y: 0, width: 1200, height: 800 }
  return {
    app, BrowserWindow, Tray, Menu: { buildFromTemplate: (template: unknown) => ({ template }) }, ipcMain: Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() }),
    nativeTheme: { shouldUseDarkColors: true },
    screen: Object.assign(new EventEmitter(), {
      getAllDisplays: () => [{ bounds: workArea, workArea, scaleFactor: 1 }], getPrimaryDisplay: () => ({ workArea })
    }),
    globalShortcut: { register: startup.registerShortcut, unregisterAll: startup.unregisterShortcuts },
    powerSaveBlocker: { start: () => 0, stop: () => undefined },
    dialog: { showErrorBox: vi.fn() }, shell: { openExternal: vi.fn() },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
    session: { fromPartition: () => ({ getUserAgent: () => 'test', setUserAgent: vi.fn(), getPreloadScripts: () => [], registerPreloadScript: vi.fn(), setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() }) }
  }
})
vi.mock('../src/cli/cliLaunch', () => ({ detectCliMode: () => false, stripCliModeArgs: (args: unknown) => args }))
vi.mock('../src/cli/electronContext', () => ({ configureElectronContext: vi.fn() }))
vi.mock('../src/mms/config/MousseConfigStore', () => ({ MousseConfigStore: { windowSettings: () => ({}) } }))
vi.mock('../src/main/startupAppearance', () => ({ readStartupAppearance: (_home: string, fallback: unknown) => fallback }))
vi.mock('../src/mms/settings/SettingsStore', async () => {
  const { getDefaultSettings } = await import('../src/shared/settings')
  return { SettingsStore: class { get() { return getDefaultSettings() }; set() {} } }
})
vi.mock('../src/main/mms/GuiMmsController', () => ({ GuiMmsController: class {
  start = vi.fn(() => startup.pending)
  prepareWindow = vi.fn(() => startup.pending)
  request = vi.fn(async (method: string) => method === 'meetings.active'
    ? { active: startup.meetingActive }
    : startup.readSettings?.() ?? { settings: {} })
  runWithSender = (_sender: unknown, run: () => unknown) => run()
  stop = vi.fn(async () => {})
  on = vi.fn()
  setExtensionPanelSink = vi.fn()
  setConnectionLog = vi.fn()
  getWindowBindingForSender = vi.fn(() => null)
  getBaseBinding = vi.fn(() => ({ profileId: 'default' }))
  // Records each service restart main hands it, with whether a window had loaded by then.
  restartService = vi.fn(async (_reason: string, _identity: string) => {
    startup.restartsAt.push(startup.windows.filter(win => !win.destroyed).length)
    return true
  })
  constructor() { startup.controller = this; startup.controllers.push(this) }
} }))
// The real log would write under the home this test resolves, which is not a test folder.
vi.mock(import('../src/main/mms/guiConnectionLog'), async (importOriginal) => ({ ...await importOriginal(), GuiConnectionLog: class {
  write = vi.fn()
  undeliverable = vi.fn()
  flushSync = vi.fn()
} }))
vi.mock('../src/main/ipc/registerGuiIpc', () => ({
  registerGuiIpc: (deps: unknown) => { startup.ipc = true; startup.ipcDeps = deps },
  getWindowShortcuts: () => startup.appShortcuts,
  attachWindowListeners: (getWindow: () => unknown) => { startup.chrome = getWindow() }
}))
vi.mock('../src/main/fonts/registerFontIpc', () => ({ registerFontIpc: vi.fn() }))
vi.mock('../src/main/appIcon', () => ({ applyAppIcon: vi.fn(), getAppIconPath: () => startup.tray.enabled ? 'icon.png' : undefined }))
vi.mock('../src/main/serviceTray', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/serviceTray')>(),
  usesServiceTray: () => startup.tray.enabled
}))
// Never asks a real service to stop: the home this test resolves is not a test folder.
vi.mock('../src/main/mms/stopServiceForQuit', () => ({ stopServiceForQuit: vi.fn(async () => { startup.stopServiceForQuit?.() }) }))
vi.mock('../src/main/windowsChrome', () => ({ refreshWindowChrome: vi.fn() }))
vi.mock('../src/main/windowResume', () => ({
  mainWindowLoadTarget: () => ({}), registerWindowForResumeRecovery: vi.fn(),
  attachWindowResumeRecovery: vi.fn(), attachWindowWebContentsRecovery: vi.fn()
}))
vi.mock('../src/main/contextMenu', () => ({ attachContextMenu: vi.fn(), copyText: vi.fn(), writePngToClipboard: vi.fn() }))
vi.mock('../src/main/applicationMenu', () => ({ setupApplicationMenu: vi.fn() }))
vi.mock('../src/main/zoomShortcuts', () => ({ attachZoomShortcuts: vi.fn(), keptZoomPreferences: () => ({}) }))
vi.mock('../src/main/devgui/devGuiMain', () => ({ isDevGuiMainEnabled: () => false }))
vi.mock('../src/main/devgui/devGuiPoller', () => ({ startDevGuiPoller: vi.fn() }))
vi.mock('../src/main/linuxRendering', () => ({ configureLinuxGpuEnvironment: () => false, configureLinuxGraphics: () => false, configureLinuxRaster: () => false, configureLinuxVsync: () => false, configureLinuxWindowing: () => false, linuxTransparencyOptions: () => ({}), restoreWaylandDisplay: () => false }))

/**
 * Imports the main process afresh and waits for its own service controller: startup awaits disk work before it builds
 * one, and until then `startup.controller` is still the previous import's.
 */
async function startMain(): Promise<void> {
  const before = startup.controllers.length
  await import('../src/main/index')
  await vi.waitFor(() => expect(startup.controllers.length).toBeGreaterThan(before))
}

it('uses memory saver by default only in the Linux main window', async () => {
  await startMain()
  await vi.waitFor(() => expect(startup.windows).toHaveLength(1))
  expect(startup.chrome).toBe(startup.windows[0])
  const args: string[] = startup.windows[0].options.webPreferences.additionalArguments
  expect(args.includes('--js-flags=--memory-saver-mode')).toBe(process.platform === 'linux')
})

it('leaves explicit V8 flags alone when creating the main window', async () => {
  vi.resetModules()
  startup.windows.length = 0
  startup.switches.set('js-flags', '--trace-gc')
  try {
    await startMain()
    await vi.waitFor(() => expect(startup.windows).toHaveLength(1))
    const args: string[] = startup.windows[0].options.webPreferences.additionalArguments
    expect(args.some(arg => arg.startsWith('--js-flags='))).toBe(false)
    expect(startup.switches.get('js-flags')).toBe('--trace-gc')
  } finally {
    startup.switches.delete('js-flags')
  }
})

it.each([false, true])('keeps the hidden browser host after the last window only with a tray or Dock (tray=%s)', async enabled => {
  vi.resetModules()
  startup.windows.length = 0
  startup.tray.enabled = enabled
  const trayCount = startup.tray.made.length
  try {
    await startMain()
    await vi.waitFor(() => expect(startup.windows).toHaveLength(1))
    if (enabled) await vi.waitFor(() => expect(startup.tray.made.length).toBeGreaterThan(trayCount))
    const dispose = vi.spyOn(startup.ipcDeps.nativeBrowser, 'dispose')
    const { BrowserWindow } = await import('electron')
    const second = new BrowserWindow({})
    startup.windows[0].destroy()
    expect(dispose).not.toHaveBeenCalled()
    second.destroy()
    expect(dispose).toHaveBeenCalledTimes(enabled || process.platform === 'darwin' ? 0 : 1)
  } finally {
    startup.tray.enabled = false
  }
})

it('starts the service before the first window loads, also when that window fails to load', async () => {
  vi.resetModules()
  startup.windows.length = 0
  startup.failLoads = 1
  try {
    await startMain()
    await vi.waitFor(() => expect(startup.failLoads).toBe(0))
    expect(startup.windows).toHaveLength(1)
    const { start } = startup.controller
    expect(start).toHaveBeenCalled()
    const load = startup.windows[0].loadURL.mock.invocationCallOrder[0] ?? startup.windows[0].loadFile.mock.invocationCallOrder[0]
    expect(start.mock.invocationCallOrder[0]).toBeLessThan(load)
  } finally {
    startup.failLoads = 0
  }
})

it('hands a service restart to the controller before any window, and one a second launch brings', async () => {
  vi.resetModules()
  startup.windows.length = 0
  startup.restartsAt.length = 0
  // Its window fails to load: the restart must not depend on it.
  startup.failLoads = 1
  const relaunched = 'a'.repeat(32)
  const argv = process.argv
  process.argv = [...argv, `--restart-service=${relaunched}`]
  try {
    await startMain()
    const controller = startup.controller
    await vi.waitFor(() => expect(controller.restartService).toHaveBeenCalledTimes(1))
    expect(controller.restartService).toHaveBeenCalledWith('requested-local-network-restart', relaunched)
    expect(startup.restartsAt).toEqual([0])

    // A relaunch that lost the single-instance race to this launch.
    const { app } = await import('electron')
    const later = 'b'.repeat(32)
    app.emit('second-instance', {}, ['/Applications/Mousse.app/Contents/MacOS/Mousse', `--restart-service=${later}`], process.cwd())
    await vi.waitFor(() => expect(controller.restartService).toHaveBeenCalledTimes(2))
    expect(controller.restartService).toHaveBeenLastCalledWith('requested-local-network-restart', later)
  } finally {
    process.argv = argv
    startup.failLoads = 0
  }
})

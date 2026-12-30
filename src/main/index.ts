import { attachLinuxWindowShape } from './linuxWindowShape'
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeTheme, protocol, screen, session, shell } from 'electron'
import { homedir } from 'os'
import { dirname, join } from 'path'
import { WarmStartCache } from './warmStartCache'

import { forgetForeignAppImage } from '../cli/appImageMounts'
import { detectCliMode, stripCliModeArgs } from '../cli/cliLaunch'
import { configureElectronContext, configureWindowlessElectron, finishElectronCli } from '../cli/electronContext'
import { guardCliProcess } from '../cli/cliProcessGuard'
import { isChatgptTokenArgv } from '../cli/fastpath/chatgptToken'
import { isSshProxyArgv } from '../cli/fastpath/sshProxy'
import { resolveMousseHome } from '../cli/paths'
import { currentDaemonIdentity, stopRunningDaemon } from '../cli/daemonShutdown'
import { SERVICE_STOP_TIMEOUT_MS } from '../cli/mmsRuntime'
import { canonicalizeHome } from '../mms/ownership/MmsOwnerLease'
import { MousseConfigStore } from '../mms/config/MousseConfigStore'
import { SettingsStore } from '../mms/settings/SettingsStore'
import { GuiMmsController } from './mms/GuiMmsController'
import { stopServiceForQuit } from './mms/stopServiceForQuit'
import { createTrayQuit } from './trayQuit'
import { attachServiceHandover, createAppRestart } from './appRestart'
import { GuiConnectionLog, logErrorReferences } from './mms/guiConnectionLog'
import { registerRendererErrorIpc, RendererErrorLog } from './diagnostics/rendererErrorLog'
import { PresentationState } from './mms/PresentationState'
import {
  attachWindowListeners,
  getWindowShortcuts,
  registerGuiIpc
} from './ipc/registerGuiIpc'
import { isAppletWebviewSource } from './applets/AppletRuntimeManager'
import { adoptAppletWebview, attachAppletWebview } from './applets/registerAppletIpc'
import { runAppletPreviewHost } from './applets/preview/host'
import { APPLET_PREVIEW_HOST_SWITCH } from '../shared/appletPreview'
import { drainBrowserPartitionPurges, eraseBrowserPartition, keepBrowserPartition } from './browser/partitionPurge'
import { MOUSSE_MEDIA_SCHEME_PRIVILEGES } from './ipc/mediaStream'
import { EXTENSION_SCHEME_PRIVILEGES, isExtensionPanelWebviewSource, type ExtensionPanelMediaLease } from './extensions/ExtensionPanelRuntimeManager'
import { ExtensionMediaProxy } from './extensions/ExtensionMediaProxy'
import {
  adoptExtensionPanelWebview,
  attachExtensionPanelWebview,
  deliverExtensionConnectionEvent,
  extensionMediaReader,
  registerExtensionIpc
} from './extensions/registerExtensionIpc'
import { registerFontIpc } from './fonts/registerFontIpc'
import { appearanceUsesAcrylic, normalizeAppearance } from '../shared/settings'
import { surfaceToWindowBackground } from '../shared/accentPalette'
import { appearanceSurfaceBase } from '../shared/themeSurfaces'
import { startupAppearanceArgument } from '../shared/startupAppearance'
import { homeFolderArgument } from '../shared/homeFolderArgument'
import { KEPT_ZOOM_ARGUMENT } from '../shared/keptZoom'
import { REMOTE_UPDATE_APP_METHODS } from '../shared/remoteUpdates'
import { readStartupAppearance } from './startupAppearance'
import { refreshWindowChrome } from './windowsChrome'
import { MAC_VIBRANCY, windowsBackgroundMaterial } from './windowMaterial'
import { applyAppIcon, getAppIconPath } from './appIcon'
import { BrowserHostConnections } from './browser/BrowserHostClient'
import type { BrowserHostControlResult } from '../shared/browserHostTransport'
import { NativeBrowserHost, threadLookupRefusal } from './browser/NativeBrowserHost'
import { NativeTabs } from './browser/NativeTabs'
import type { BrowserThreadFacts } from '../shared/nativeBrowser'
import {
  attachWindowResumeRecovery,
  attachWindowWebContentsRecovery,
  mainWindowLoadTarget,
  registerWindowForResumeRecovery
} from './windowResume'
import { attachContextMenu, copyText, writePngToClipboard } from './contextMenu'
import { startDesktopUpdates, startRemoteUpdateAgent } from './updates'
import { startWhatsNew, type WhatsNew } from './changelog/whatsNew'
import type { RemoteUpdateAgent } from './updates/remoteUpdateAgent'
import { freeInstallFolder, listInstallFolderProcesses } from './updates/installFolder'
import { INSTALL_QUIT_DEADLINE_MS } from './updates/installGate'
import { prepareUpdateInstall, recoverUpdateInstall } from './updates/installHandoff'
import type { DesktopUpdater } from './updates/DesktopUpdater'
import { setupApplicationMenu } from './applicationMenu'
import { attachZoomShortcuts, keptZoomPreferences } from './zoomShortcuts'
import { attachFileFullScreen } from './fileFullScreen'
import { attachMenuShortcutGate } from './menu/menuShortcutGate'
import { clearGuestShortcuts } from './menu/guestShortcutForward'
import { openExternalSafely } from './safeExternalUrl'
import { attachDevGuiConsoleCapture, isDevGuiMainEnabled } from './devgui/devGuiMain'
import { startDevGuiPoller } from './devgui/devGuiPoller'
import { configureLinuxGpuEnvironment, configureLinuxGraphics, configureLinuxVsync, configureLinuxWindowing, linuxTransparencyOptions, restoreWaylandDisplay, startCliWithoutDisplay } from './linuxRendering'
import { addFieldTrial, addToSwitchList, HEADPHONES_SEEN_SOONER_TRIAL, KEEP_GPU_PROGRAMS_FEATURE, STALE_PAGE_SCALE_FEATURE } from '../shared/chromiumSwitches'
import { watchKeepAwake } from './keepAwake'
import { createServiceTray, updateServiceTrayMenu, usesServiceTray } from './serviceTray'
import { PillWindow } from './pill/PillWindow'
import { PillGlobalShortcuts } from './pill/globalShortcuts'
import { pillActionFromArgv } from './pill/pillLaunch'
import { resolveBindings, type CommandRun } from '../shared/commands'
import type { MousseSettings } from '../shared/settings'
import type { PillAction, PillPosition, PillSettings } from '../shared/pill'
import { WindowRoles } from './windows/windowRoles'
import { attachPairLinks, pairLinkFrom, PAIR_LINK_IPC } from './pairLink'
import { startNetHelperInstead } from './netHelperEntry'

/** User args for dual-mode CLI (`Mousse.exe --cli …` or dev `electron . --cli …`). */
function electronCliArgv(): string[] {
  const raw =
    process.defaultApp || /[\\/]electron(.\w+)?$/i.test(process.execPath)
      ? process.argv.slice(2)
      : process.argv.slice(1)
  return stripCliModeArgs(raw)
}

// Before anything reads them: the AppImage variables of another app that started this one are not its own.
forgetForeignAppImage()
// `$MOUSSE_HOME/bin/mousse-helper` on a Linux AppImage install runs the AppImage file with `--net-helper`: this process
// becomes the network helper before anything else runs. It goes on only when that failed, to exit.
const helperStartFailed = startNetHelperInstead(app)
// The daemon starts the app's binary as an applet preview host (`preview_applet`): one render, no app, no CLI.
const isAppletPreviewHost = !helperStartFailed && process.argv.includes(APPLET_PREVIEW_HOST_SWITCH)
const isCliMode = !helperStartFailed && !isAppletPreviewHost && detectCliMode(process.argv)
// A CLI command ends quietly when its output closes, and an uncaught error never opens Electron's error dialog.
if (isCliMode) guardCliProcess((code) => app.exit(code))
// Linux with no display: a CLI command starts again headless before Chromium sets up X11 or Wayland and aborts. Runs
// first, so nothing below sees a process that is about to be replaced.
const cliStartFailed = isCliMode && startCliWithoutDisplay(app, process.platform, process.env)
// Codex runs the ChatGPT token command for every token it needs: it answers before Electron is
// ready, without the CLI's module graph, a vault context or a dock icon.
const isChatgptTokenCommand = isCliMode && isChatgptTokenArgv(electronCliArgv())
// The editor proxy (`net ssh-proxy`) is started by an editor's `ssh` on every reconnect, and answers the same way.
// The launchers run it as a script of its own when they can (`out/cli/ssh-proxy.js`); this is the way in when
// they cannot.
const isSshProxyCommand = isCliMode && isSshProxyArgv(electronCliArgv())
if (!helperStartFailed && !isChatgptTokenCommand && !isSshProxyCommand && !isAppletPreviewHost) configureElectronContext(app, isCliMode ? electronCliArgv() : [])
// A CLI command or the daemon opens no window: no GPU or network service process, and no Dock icon, for it.
if (isCliMode) configureWindowlessElectron(app)

if (helperStartFailed || cliStartFailed) {
  // startNetHelperInstead or startCliWithoutDisplay printed why and is exiting.
} else if (isAppletPreviewHost) {
  runAppletPreviewHost()
} else if (isChatgptTokenCommand) {
  void import('../cli/fastpath/chatgptToken')
    .then(({ runChatgptToken }) => runChatgptToken(electronCliArgv()))
    .then((code) => app.exit(code), () => app.exit(1))
} else if (isSshProxyCommand) {
  void import('../cli/fastpath/sshProxy')
    .then(({ runSshProxy }) => runSshProxy(electronCliArgv()))
    .then((code) => app.exit(code), () => app.exit(1))
} else if (isCliMode) {
  // Packaged / dual-mode headless CLI — no GUI, no single-instance lock (GUI may already be open).
  void app.whenReady().then(async () => {
    try {
      // Propagate the packaged version into the long-running daemon and HTTP discovery.
      process.env.MOUSSE_VERSION = app.getVersion()
      const { runCliMain } = await import('../cli/runCliMain')
      await runCliMain(electronCliArgv())
      finishElectronCli(app)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`${message}\n`)
      finishElectronCli(app, 1)
    }
  })
} else {
  startGuiApp()
}

/**
 * Phase 3 GUI: connect to standalone MMS daemon via local protocol.
 * Electron never takes the home's lock and never stops the daemon on quit.
 */
/** The longest a quit waits for the warm start file to be written. */
const WARM_START_QUIT_WAIT_MS = 500

function startGuiApp(): void {
  if (configureLinuxWindowing(app, process.platform, process.env)) return
  restoreWaylandDisplay(process.env)
  configureLinuxGraphics(app, process.platform, process.env)
  configureLinuxVsync(app, process.platform, process.env)
  configureLinuxGpuEnvironment(app, process.platform, process.env)
  // Keeps compiled WebGL programs (the bot face shader) on disk between launches; see the constant.
  addToSwitchList(app.commandLine, 'enable-features', KEEP_GPU_PROGRAMS_FEATURE)
  // Pictures of a browser tab, and so an agent's clicks, match the page at any screen scale; see the constant.
  addToSwitchList(app.commandLine, 'disable-features', STALE_PAGE_SCALE_FEATURE)
  // Voice chat on headphones hears what is said over its first reply; see the constant.
  addFieldTrial(app.commandLine, HEADPHONES_SEEN_SOONER_TRIAL, 'Enabled')
  // Allows streamed byte-range video playback over `mousse-media://` without buffering files whole in RAM, and the
  // extension panel schemes (`mousse-ext://` package files, `mousse-ext-media://` leased media), served only in panel
  // slot partitions.
  protocol.registerSchemesAsPrivileged([MOUSSE_MEDIA_SCHEME_PRIVILEGES, ...EXTENSION_SCHEME_PRIVILEGES])
  const windows = new WindowRoles()
  let mainWindow: BrowserWindow | null = null
  let mainWindowLoad: Promise<void> | null = null
  let pillWindow: PillWindow | null = null
  let pillSettings: PillSettings = {}
  let pillSettingsRevision = 0
  let guiMms: GuiMmsController | null = null
  let connectionLog: GuiConnectionLog | undefined
  let settings: SettingsStore | null = null
  let isQuitting = false
  let bootstrapComplete = false
  let bootstrapPromise: Promise<void> | null = null
  let shutdownPromise: Promise<void> | null = null
  let shutdownComplete = false
  let ipcRegistered = false
  let resumeRecoveryAttached = false
  let devGuiPollerStop: (() => void) | null = null
  let desktopUpdater: DesktopUpdater | null = null
  let whatsNew: WhatsNew | null = null
  let remoteUpdateAgent: RemoteUpdateAgent | null = null
  let serviceTray: import('electron').Tray | null = null
  let trayQuitRequested = false
  let mousseHome: string | null = null
  /** What each profile's window last showed; read once here, written in the background (see WarmStartCache). */
  let warmStart: WarmStartCache | null = null
  /** Set by the tray's Quit: this quit also stops the background service. */
  let stopServiceOnQuit = false

  const presentation = new PresentationState()
  // The main window's browser: tabs of this computer's threads, each scoped to the profile main bound the window to.
  const nativeBrowser: NativeBrowserHost = new NativeBrowserHost({
    window: () => windows.getMain(),
    profileOf: (senderId) => guiMms?.getWindowBindingForSender(senderId)?.profileId ?? null,
    thread: async (sender, threadId) => {
      const controller = guiMms
      // No service is no answer: never taken for a thread that is gone.
      if (!controller) throw new Error('The service is not connected')
      try {
        const answer = await controller.runWithSender(sender, () =>
          controller.request<{ thread?: BrowserThreadFacts; ownerBot?: { botId?: unknown } }>('threads.get', { threadId }))
        const thread = answer.thread
        if (!thread) return null
        const botId = answer.ownerBot?.botId
        // Only the facts that decide, read one by one: nothing else of the row can stand in for the bot owner.
        return {
          id: thread.id,
          ...(thread.node ? { node: thread.node } : {}),
          ...(thread.runsOn ? { runsOn: thread.runsOn } : {}),
          ...(thread.botOwned ? { botOwned: true as const } : {}),
          ...(thread.archivedAt ? { archivedAt: thread.archivedAt } : {}),
          ...(typeof botId === 'string' && botId ? { ownerBot: { botId } } : {})
        }
      } catch (error) {
        const refusal = threadLookupRefusal(error)
        if (refusal !== undefined) return refusal
        throw error
      }
    },
    createTabs: (events) => new NativeTabs(events),
    erasePartition: (partition) => eraseBrowserPartition({ userDataPath: app.getPath('userData'), fromPartition: (name) => session.fromPartition(name) }, partition),
    keepPartition: (partition) => { void keepBrowserPartition(app.getPath('userData'), partition).catch(() => false) },
    desktop: {
      showMenu: (template, window) => Menu.buildFromTemplate(template).popup({ window }),
      openExternal: (url) => { void openExternalSafely((target) => shell.openExternal(target), url, 'browserPageMenu') },
      copyText,
      copyPicture: (png) => writePngToClipboard(png)
    },
    // Read at call time: the connections are made just below, around this host's background handler.
    control: (profileId, request): Promise<BrowserHostControlResult> => browserHosts.control(profileId, request)
  })
  const browserHosts: BrowserHostConnections = new BrowserHostConnections(nativeBrowser.background)

  const gotSingleInstanceLock = app.requestSingleInstanceLock()

  if (!gotSingleInstanceLock) {
    app.quit()
    return
  }

  const pillShortcuts = new PillGlobalShortcuts(
    globalShortcut,
    { platform: process.platform, env: process.env, isPackaged: app.isPackaged, execPath: process.execPath },
    dispatchPillShortcut,
    (status) => { windows.getMain()?.webContents.send('pill:shortcutStatusChanged', status) }
  )
  const launchPillAction = pairLinkFrom(process.argv) ? undefined : pillActionFromArgv(process.argv)
  let openMainOnStartup = !launchPillAction
  // Both launches can arrive before the first authoritative daemon settings read.
  let pendingPillActions: PillAction[] | null = launchPillAction ? [launchPillAction] : []

  // `mousse://pair` links (design 1b §5.2): the launch argv, a second instance's argv, and macOS `open-url`.
  const pairLinks = attachPairLinks({
    app,
    ipc: ipcMain,
    argv: process.argv,
    env: process.env,
    notify: () => {
      if (isQuitting || closingForQuit()) return
      windows.getMain()?.webContents.send(PAIR_LINK_IPC.arrived)
      if (app.isReady()) openWindowFromBackground()
    }
  })

  app.on('second-instance', (_event, argv) => {
    // Quitting: nothing comes back on screen.
    if (isQuitting || closingForQuit()) return
    if (pairLinks.fromArgv(argv)) return
    const action = pillActionFromArgv(argv)
    if (action) {
      if (pendingPillActions) pendingPillActions.push(action)
      else dispatchPillAction(action)
      return
    }
    openWindowFromBackground()
  })

  async function openMousse(): Promise<BrowserWindow | null> {
    if (isQuitting || closingForQuit()) return null
    openMainOnStartup = true
    if (!bootstrapComplete) {
      await bootstrap()
      const existing = windows.getMain()
      if (existing || isQuitting || closingForQuit()) return existing
    }
    return createWindow()
  }

  function openWindowFromBackground(): void {
    void openMousse().catch((error) => console.error('Failed to create Mousse window:', error))
  }

  /** The tray's way to end everything: Mousse goes at once and its background service stops itself. */
  const quitAndStopService = createTrayQuit({
    windows: () => BrowserWindow.getAllWindows(),
    isQuitting: () => isQuitting,
    destroyTray: () => {
      serviceTray?.destroy()
      serviceTray = null
    },
    quit: () => {
      stopServiceOnQuit = true
      void beginQuit()
    }
  })

  /** Restarting the app (and with it, when asked, the background service): see `createAppRestart`. */
  const appRestart = createAppRestart({
    windows: () => BrowserWindow.getAllWindows(),
    argv: () => process.argv.slice(1),
    serviceIdentity: () => (mousseHome ? currentDaemonIdentity(canonicalizeHome(mousseHome)) : null),
    relaunch: (args) => app.relaunch({ args }),
    shutdown: () => coordinatedShutdown(),
    quit: () => app.quit()
  })

  /**
   * Restarting the background service (`RESTART_SERVICE_ARG`), whatever happens to the window: asked for by this
   * launch's arguments or a second launch's; the connection runs it once it exists (`bootstrap`).
   */
  const serviceHandover = attachServiceHandover({ app, argv: process.argv, accepting: () => !isQuitting && !closingForQuit() })

  /** Windows are closing for the tray's Quit or for a restart: nothing opens again meanwhile. */
  function closingForQuit(): boolean {
    return quitAndStopService.closing || appRestart.closing
  }

  function quitFromPillOrTray(): void {
    if (trayQuitRequested) return
    trayQuitRequested = true
    quitAndStopService()
    void quitAndStopService.decided().then((quit) => {
      trayQuitRequested = false
      if (!quit) syncPillWindow()
    })
  }

  function syncPillWindow(): void {
    if (isQuitting || closingForQuit()) return
    const controller = guiMms
    if (!controller) return
    if (pillSettings.enabled && !pillWindow) {
      const pill = new PillWindow({
        windows,
        // A cold toggle starts from a hidden pill, so the first press shows it.
        showOnReady: !(pendingPillActions && launchPillAction === 'toggle-pill'),
        settings: () => pillSettings,
        isMeetingRecording: sender => controller.runWithSender(sender, async () => {
          const { active } = await controller.request<{ active: boolean }>('meetings.active')
          return active
        }),
        savePosition: (layout: string, position: PillPosition) =>
          controller.request('settings.set', { partial: { pill: { position: { [layout]: position } } } }),
        onVisibilityChanged: refreshPillTray,
        onClosed: () => {
          if (pillWindow === pill) pillWindow = null
          refreshPillTray()
        }
      })
      pillWindow = pill
      refreshPillTray()
    } else if (!pillSettings.enabled && pillWindow) {
      pillWindow.destroy()
    }
  }

  function applyPillSettings(next: MousseSettings): void {
    pillSettingsRevision++
    pillSettings = next.pill ?? {}
    syncPillWindow()
    pillShortcuts.update(pillSettings)
    const actions = pendingPillActions
    pendingPillActions = null
    for (const action of actions ?? []) dispatchPillAction(action)
  }

  function dispatchPillAction(action: PillAction): void {
    if (isQuitting || closingForQuit() || !pillSettings.enabled) return
    pillWindow?.dispatchAction(action)
  }

  function dispatchPillShortcut(action: PillAction, binding: string): void {
    if (isQuitting || closingForQuit() || !pillSettings.enabled) return
    const main = windows.getMain()
    if (main?.isFocused() && resolveBindings(getWindowShortcuts(main.webContents.id) ?? {}, process.platform).has(binding)) {
      main.webContents.send('commands:run', { binding, source: 'key' } satisfies CommandRun)
      return
    }
    dispatchPillAction(action)
  }

  async function setPillEnabled(enabled: boolean): Promise<void> {
    if (isQuitting || closingForQuit() || !guiMms) return
    await guiMms.request('settings.set', { partial: { pill: { enabled } } })
  }

  const trayActions = { open: openWindowFromBackground, quitAndStop: quitFromPillOrTray }
  function refreshPillTray(): void {
    if (serviceTray) updateServiceTrayMenu(serviceTray, trayActions, pillTrayAction())
  }

  function pillTrayAction() {
    return {
      visible: pillWindow?.window.isVisible() ?? false,
      toggle: () => {
        if (isQuitting || closingForQuit()) return
        if (pillWindow) {
          pillWindow.toggleVisibility()
          return
        }
        void setPillEnabled(true).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          dialog.showErrorBox('Could not change whether the pill is shown', message)
        })
      }
    }
  }

  /**
   * An update install does not start once the tray's quit began: the installer would start Mousse
   * again after the person stopped it. While the tray's quit is still closing windows, the installer
   * waits for it and starts only if a window kept Mousse open.
   */
  async function installUnlessQuitting(prepare: () => Promise<void>): Promise<void> {
    if (stopServiceOnQuit) throw new Error('Mousse is quitting.')
    await prepare()
    if (stopServiceOnQuit || await quitAndStopService.decided()) throw new Error('Mousse is quitting.')
  }

  function ensureServiceTray(): void {
    if (serviceTray || !usesServiceTray()) return
    const iconPath = getAppIconPath()
    if (!iconPath) return
    try {
      serviceTray = createServiceTray(iconPath, trayActions, pillTrayAction())
    } catch (error) {
      console.error('Tray icon could not start:', error instanceof Error ? error.message : String(error))
    }
  }

  async function createWindow(): Promise<BrowserWindow | null> {
    if (!settings) return null
    // Do not create a second main window if one exists.
    const existing = windows.getMain()
    if (existing) {
      await mainWindowLoad
      if (existing.isDestroyed()) return null
      if (existing.isMinimized()) existing.restore()
      existing.show()
      existing.focus()
      return existing
    }

    const isWindows = process.platform === 'win32'
    const isMac = process.platform === 'darwin'
    const appearance = normalizeAppearance(settings.get().appearance)
    // The native material (Windows acrylic, macOS vibrancy, KDE blur behind) supplies
    // the blur; renderer surfaces only tint the glass.
    const useAcrylic = appearanceUsesAcrylic(appearance)

    const zoomFile = join(app.getPath('userData'), 'window-zoom.json')
    const rendererArgs = [startupAppearanceArgument(appearance), homeFolderArgument(homedir()), KEPT_ZOOM_ARGUMENT]
    // Keep V8's memory policy local to the Linux main window. Respect explicit launcher flags.
    if (process.platform === 'linux' && !app.commandLine.hasSwitch('js-flags')) {
      rendererArgs.push('--js-flags=--memory-saver-mode')
    }

    mainWindow = new BrowserWindow({
      show: false,
      width: 1400,
      height: 900,
      minWidth: 900,
      minHeight: 600,
      title: 'Mousse',
      icon: getAppIconPath(),
      fullscreenable: false,
      ...linuxTransparencyOptions(process.platform),
      ...(isWindows
        ? {
            titleBarStyle: 'hidden' as const,
            thickFrame: true,
            autoHideMenuBar: true
          }
        : {
            frame: false
          }),
      backgroundColor: surfaceToWindowBackground(
        appearanceSurfaceBase(appearance, nativeTheme?.shouldUseDarkColors ?? true),
        useAcrylic || process.platform === 'linux' ? 0 : 1
      ),
      ...(isWindows
        ? { backgroundMaterial: windowsBackgroundMaterial(useAcrylic) }
        : {}),
      ...(isMac
        ? {
            titleBarStyle: 'hiddenInset' as const,
            trafficLightPosition: { x: 14, y: 13 },
            ...(useAcrylic ? { vibrancy: MAC_VIBRANCY } : {})
          }
        : {}),
      webPreferences: {
        preload: join(__dirname, '../preload/index.mjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        webviewTag: true,
        // Lets the local speech models run ONNX Runtime on several threads. The window is not
        // cross-origin isolated (it loads from file:// and embeds webviews), so this enables
        // SharedArrayBuffer for this window and its workers only: webview guests and other
        // windows do not inherit it, unlike the app-wide `enable-features` switch.
        enableBlinkFeatures: 'SharedArrayBuffer',
        ...keptZoomPreferences(zoomFile),
        additionalArguments: rendererArgs
      }
    })

    windows.register(mainWindow, 'main')
    const createdWindow = mainWindow
    attachWindowListeners(() => createdWindow, settings)
    mainWindow.on('close', () => console.info('[window] Main window close event'))
    mainWindow.on('closed', () => {
      if (mainWindow !== createdWindow) return
      mainWindow = null
      mainWindowLoad = null
    })
    attachLinuxWindowShape(mainWindow)

    // Once only: Electron emits `ready-to-show` on this window again for every <webview> guest that draws its first
    // frame (an applet mounting), and `show()` activates the window. On Windows that took focus
    // from the app the person was working in whenever agent work brought a new webview on screen.
    mainWindow.once('ready-to-show', () => {
      createdWindow.show()
      if (settings) refreshWindowChrome(createdWindow, settings)
    })

    mainWindow.webContents.setWindowOpenHandler((details) => {
      void openExternalSafely((url) => shell.openExternal(url), details.url, 'windowOpen')
      return { action: 'deny' }
    })

    mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
      // An extension panel goes to its lease's slot partition with the guest preload, or nowhere.
      if (isExtensionPanelWebviewSource(params.src)) {
        if (!mainWindow || !attachExtensionPanelWebview(mainWindow.webContents, webPreferences, params)) event.preventDefault()
        return
      }
      // An applet page goes to its applet's own session, or nowhere.
      if (isAppletWebviewSource(params.src)) {
        if (!mainWindow || !attachAppletWebview(mainWindow.webContents, webPreferences, params)) event.preventDefault()
        return
      }
      event.preventDefault()
    })
    createdWindow.webContents.on('did-attach-webview', (_event, guest) => {
      if (adoptExtensionPanelWebview(createdWindow.webContents, guest)) return
      if (adoptAppletWebview(createdWindow.webContents, guest)) return
    })
    const createdWindowId = createdWindow.webContents.id
    createdWindow.webContents.once('destroyed', () => clearGuestShortcuts(createdWindowId))

    attachContextMenu(mainWindow.webContents, () => mainWindow)
    attachZoomShortcuts(mainWindow.webContents, zoomFile)
    attachFileFullScreen(mainWindow, { displayBounds: (bounds) => screen.getDisplayMatching(bounds).bounds })
    attachMenuShortcutGate(mainWindow.webContents, () => getWindowShortcuts(createdWindowId))
    // Dev-only: buffer the renderer console so Mousse tools can read it.
    if (isDevGuiMainEnabled()) attachDevGuiConsoleCapture(mainWindow.webContents)

    // Paint the actual shell before daemon discovery or profile binding. The
    // trusted IPC wrapper opens this window's session on its initial profile
    // requests; profileReady keeps domain panels and guest creation gated.
    mainWindowLoad = process.env.ELECTRON_RENDERER_URL
      ? createdWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
      : createdWindow.loadFile(join(__dirname, '../renderer/index.html'))
    try {
      await mainWindowLoad
    } catch (error) {
      if (!createdWindow.isDestroyed()) createdWindow.destroy()
      throw error
    }
    if (createdWindow.isDestroyed()) return null

    const mainTarget = mainWindowLoadTarget()
    registerWindowForResumeRecovery(createdWindow, mainTarget)
    attachWindowWebContentsRecovery(createdWindow, mainTarget)
    return createdWindow
  }

  /**
   * Singleton bootstrap: connect to daemon as client (start if absent).
   * Never constructs MousseMainService / never takes ownership.
   */
  async function bootstrap(): Promise<void> {
    if (bootstrapComplete) return
    if (bootstrapPromise) {
      await bootstrapPromise
      return
    }

    bootstrapPromise = (async () => {
      const homeDir = resolveMousseHome(process.env.MOUSSE_HOME)
      process.env.MOUSSE_HOME = homeDir
      mousseHome = homeDir
      const repoRoot =
        process.env.MOUSSE_REPO_ROOT || (app.isPackaged ? homedir() : process.cwd())

      // Local settings for window chrome only — not MMS ownership. Never
      // persist: this conf is loaded once and its scheduled section goes
      // stale; a whole-file write from here would stomp daemon-owned changes.
      // A retry after a failed first window reuses these: IPC is registered once
      // with them, so new ones would leave IPC on a controller nothing starts.
      if (!settings) {
        const config = MousseConfigStore.windowSettings(homeDir)
        settings = new SettingsStore(config)
        settings.set({ appearance: readStartupAppearance(homeDir, settings.get().appearance) })
      }

      connectionLog ??= new GuiConnectionLog(homeDir)
      if (!guiMms) {
        const controller = new GuiMmsController({ homeDir })
        controller.setConnectionLog(connectionLog)
        // A start after an update shows as a new version here; the restart itself has no other trace in main.
        connectionLog.write('app.start', { version: app.getVersion(), packaged: app.isPackaged, pid: process.pid })
        // Each "Something went wrong … Reference: <id>" main shows can be found here, with its redacted causes.
        logErrorReferences(connectionLog)
        const startedLog = connectionLog
        app.once('will-quit', () => startedLog.flushSync())
        controller.on('error', (error: Error) => {
          console.error('MMS connection failed:', error.message)
        })
        controller.on('window-subscribed', ({ profileId }: { profileId: string }) => browserHosts.serve(homeDir, profileId))
        controller.on('window-profile-changing', ({ senderId }: { senderId: number }) => nativeBrowser.profileChanging(senderId))
        // Panel commands and live panel events reach the window's mounted guests from main, not through its page.
        controller.setExtensionPanelSink((senderId, event) => deliverExtensionConnectionEvent(senderId, event, () => [mainWindow]))
        controller.on('event', (event: import('../mms/protocol/types').ProtocolEvent) => {
          if (isQuitting || event.type !== 'settings.changed' || event.profileId !== controller.getBaseBinding()?.profileId) return
          const next = (event.data as { settings?: MousseSettings } | null)?.settings
          if (next) applyPillSettings(next)
        })
        const readPillSettings = async (): Promise<void> => {
          const revision = pillSettingsRevision
          const { settings: next } = await controller.request<{ settings: MousseSettings }>('settings.get')
          if (!isQuitting && revision === pillSettingsRevision) applyPillSettings(next)
        }
        controller.on('resnapshot', (event: { reason?: string }) => {
          if (!event.reason?.startsWith('reconnect:')) return
          void readPillSettings().catch((error: unknown) => console.error('Pill settings could not be refreshed:', error))
        })
        // While the service reports working runs, the computer does not sleep (Settings → General → Threads).
        watchKeepAwake(controller)
        guiMms = controller
      }
      const browserMms = guiMms
      // A service restart asked for by this launch or a second one runs now, before any window loads.
      serviceHandover.connect(browserMms)

      if (!warmStart) {
        warmStart = new WarmStartCache(join(app.getPath('userData'), 'warm-start.json'))
        // Read while the window loads; the window asks for it once its page runs.
        void warmStart.load()
      }

      if (!ipcRegistered) {
        registerFontIpc()
        registerRendererErrorIpc(new RendererErrorLog(homeDir, { connectionLog }))
        registerGuiIpc(
          {
            guiMms,
            presentation,
            settings,
            nativeBrowser,
            repoRoot,
            restartApp: appRestart,
            systemAudio: {
              session: session.defaultSession,
              isPillFrame: frame => pillWindow?.ownsRendererFrame(frame) === true
            },
            pill: {
              getWindow: () => pillWindow,
              shortcutStatus: () => pillShortcuts.getStatus(),
              openMousse,
              hide: () => setPillEnabled(false),
              quit: quitFromPillOrTray
            },
            connectionLog,
            // Development only: see `createDevTurnEndDropper`. An installed build never reads the variable.
            devDropTurnEnd: !app.isPackaged && process.env.MOUSSE_DEV_DROP_TURN_END === '1',
            warmStart
          },
          windows
        )
        const extensionsMms = guiMms
        registerExtensionIpc(
          {
            handle: (channel, handler) => {
              ipcMain.removeHandler(channel)
              ipcMain.handle(channel, handler)
            },
            on: (channel, listener) => {
              ipcMain.removeAllListeners(channel)
              ipcMain.on(channel, listener)
            }
          },
          extensionsMms,
          {
            allowedWindows: () => [mainWindow],
            preloadPath: join(__dirname, '../preload/extensionPanelGuest.cjs'),
            media: new ExtensionMediaProxy<ExtensionPanelMediaLease>(extensionMediaReader(extensionsMms))
          }
        )
        ipcRegistered = true
      }

      if (!resumeRecoveryAttached && settings) {
        attachWindowResumeRecovery(settings)
        resumeRecoveryAttached = true
      }

      // "What's new" reads the version an update replaced before the updater clears it. Optional like updates.
      try {
        whatsNew ??= startWhatsNew({
          userData: app.getPath('userData'),
          current: app.getVersion(),
          packaged: app.isPackaged || process.env.MOUSSE_WHATS_NEW_IN_DEV === '1'
        })
      } catch (error) {
        console.error('What\'s new could not start:', error instanceof Error ? error.message : String(error))
      }

      // Before the window, so its first request for update state has a handler. Updates are
      // optional: a failure here must not stop Mousse from opening.
      try {
        desktopUpdater ??= startDesktopUpdates({
          home: homeDir,
          // The installer replaces Mousse.exe, which also hosts the background service.
          prepareInstall: () => installUnlessQuitting(() => prepareUpdateInstall({
            controller: guiMms,
            stopService: () => stopRunningDaemon(canonicalizeHome(homeDir), { reason: 'update', timeoutMs: SERVICE_STOP_TIMEOUT_MS }),
            // Services of other clients or earlier sessions, `mousse-cli` commands and the voice engine run the same
            // files; the installer cannot replace them while they run. A development build's executable is the
            // shared Electron runtime, which other checkouts run too: only an installed build checks its folder.
            freeInstallFolder: async () => {
              if (!app.isPackaged) return
              await freeInstallFolder({
                selfPid: process.pid,
                list: () => listInstallFolderProcesses(dirname(process.execPath)),
                stopService: async (otherHome, timeoutMs) => {
                  await stopRunningDaemon(canonicalizeHome(otherHome), { reason: 'update', timeoutMs })
                },
                kill: (pid) => process.kill(pid)
              })
            }
          })),
          // The installer is running: quit even when a window would hold the quit back.
          onInstallStarted: () => {
            setTimeout(() => app.exit(0), INSTALL_QUIT_DEADLINE_MS).unref()
          },
          runningTurns: async () => {
            if (!guiMms) throw new Error('No service')
            const answer = await guiMms.request<{ runningTurns?: unknown }>(REMOTE_UPDATE_APP_METHODS.turns, {}, 5_000)
            if (!Number.isSafeInteger(answer?.runningTurns) || (answer.runningTurns as number) < 0) throw new Error('No count')
            return answer.runningTurns as number
          },
          recoverInstall: async () => {
            // The tray's quit began: nothing starts again.
            if (stopServiceOnQuit) return
            await recoverUpdateInstall({ controller: guiMms })
            for (const window of BrowserWindow.getAllWindows()) {
              if (!window.isDestroyed()) window.webContents.reload()
            }
          }
        })
        // Update requests from the user's other computers: only while this app runs and can install them.
        if (desktopUpdater && guiMms && !remoteUpdateAgent) remoteUpdateAgent = startRemoteUpdateAgent(guiMms, desktopUpdater)
      } catch (error) {
        console.error('In-app updates could not start:', error instanceof Error ? error.message : String(error))
      }
      // The service starts before the window is made and loaded, so both start at the same time. Failures reach the
      // profile bootstrap requests and their in-window Retry action rather than a splash/modal, and are tried again.
      const chromeSettings = settings
      void browserMms.start().then(async () => {
        if (isQuitting) return
        const binding = browserMms.getBaseBinding()
        if (binding) browserHosts.serve(homeDir, binding.profileId)
        if (isDevGuiMainEnabled() && !devGuiPollerStop) {
          devGuiPollerStop = startDevGuiPoller(browserMms, () => mainWindow)
        }
        const revision = pillSettingsRevision
        const snap = await browserMms.request<{ settings: MousseSettings }>('settings.get')
        if (isQuitting) return
        chromeSettings.set(snap.settings)
        if (revision === pillSettingsRevision) applyPillSettings(snap.settings)
        if (mainWindow && !mainWindow.isDestroyed()) refreshWindowChrome(mainWindow, chromeSettings)
        if (!openMainOnStartup && !pillSettings.enabled) void beginQuit()
      }).catch((error: unknown) => {
        console.error('Workspace service startup failed:', error instanceof Error ? error.message : String(error))
        if (!openMainOnStartup) void beginQuit()
      })
      // All chrome/IPC handlers must exist before the renderer's first frame.
      // Restore the exact window's chats only after its renderer subscribes.
      if (openMainOnStartup) await createWindow()
      ensureServiceTray()
      bootstrapComplete = true
    })()

    try {
      await bootstrapPromise
    } finally {
      bootstrapPromise = null
    }
  }

  /**
   * Disconnect GUI client only — daemon keeps running.
   */
  async function coordinatedShutdown(): Promise<void> {
    if (shutdownPromise) return shutdownPromise
    isQuitting = true
    pillShortcuts.update({})
    shutdownPromise = (async () => {
      // What the windows showed is written while the connection closes; a slow disk never holds the quit.
      const warmStartWritten = Promise.race([
        warmStart?.flush().catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, WARM_START_QUIT_WAIT_MS).unref())
      ])
      try {
        if (devGuiPollerStop) {
          devGuiPollerStop()
          devGuiPollerStop = null
        }
        desktopUpdater?.dispose()
        await browserHosts.stop()
        if (stopServiceOnQuit) await stopServiceForQuit(guiMms, mousseHome)
        else if (guiMms) await guiMms.stop()
      } catch (err) {
        console.error('guiMms.stop failed during shutdown:', err)
      }
      guiMms = null
      nativeBrowser.dispose()
      await warmStartWritten
      serviceTray?.destroy()
      serviceTray = null
      shutdownComplete = true
    })()
    await shutdownPromise
  }

  async function beginQuit(): Promise<void> {
    await coordinatedShutdown()
    app.quit()
  }

  app
    .whenReady()
    .then(async () => {
      setupApplicationMenu()
      applyAppIcon()
      // Folders of deleted bots' and threads' browser sessions go before any page can open in them.
      await drainBrowserPartitionPurges(app.getPath('userData')).catch(() => [])
      return bootstrap()
    })
    .catch((error) => {
      console.error('Failed to start Mousse:', error)
      if (!openMainOnStartup) {
        void beginQuit()
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      dialog.showErrorBox('Mousse could not finish starting', message)
    })

  // A hidden tab host is a BaseWindow. Without a tray it must not keep an otherwise
  // unreachable app alive or prevent Electron from emitting window-all-closed.
  app.on('browser-window-created', (_event, window) => {
    window.once('closed', () => {
      if (process.platform === 'darwin' || serviceTray || isQuitting || trayQuitRequested || appRestart.closing) return
      if (!BrowserWindow.getAllWindows().some(other => !other.isDestroyed())) nativeBrowser.dispose()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform === 'darwin') return
    if (trayQuitRequested || appRestart.closing) return
    // The tray icon keeps the app reachable while the background service runs.
    if (serviceTray && !isQuitting) return
    // No embedded MMS work to retain — quit disconnects client only.
    void beginQuit()
  })

  app.on('activate', () => {
    if (launchPillAction && !bootstrapComplete) return
    openWindowFromBackground()
  })

  app.on('before-quit', (event) => {
    if (shutdownComplete) return
    event.preventDefault()
    void coordinatedShutdown().then(() => {
      app.quit()
    })
  })
}

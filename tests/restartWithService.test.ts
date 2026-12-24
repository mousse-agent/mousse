/**
 * "Restart service" on the macOS Local Network notice restarts the app and its background service together, and
 * never leaves the person with an app or a service that is gone.
 *
 * Inputs:
 * - which restart: the notice's button (`lanAccess:restartService`) or the app's own restart (`app:restart`);
 * - the windows: all close, or one stays open with unsaved edits (its `beforeunload`);
 * - the new app: launches (and stops the old service), or never launches;
 * - which launch gets the restart: the relaunched app itself, or another launch (the Dock) that started first and
 *   receives the relaunch's arguments (`second-instance`), connected already or not;
 * - when the flag arrives: before the old service left, again during the handover (a second flagged launch), or after
 *   a launch found the old service gone and started a fresh one;
 * - the new app's window: loads, or never does (a failed load);
 * - the next service: starts, or its first start fails.
 *
 * The old app never stops the service: the relaunched app does. So a restart that a window holds back, or a new app
 * that never launches, leaves the service running. The main process hands the service over without any window, and a
 * first start that fails keeps trying by itself.
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) }, removeHandler: () => undefined, removeAllListeners: () => undefined, on: () => undefined },
  BrowserWindow: { getAllWindows: () => [] },
  Notification: class {},
  app: { getPath: () => '', getVersion: () => '0.0.0', on: () => undefined },
  shell: {},
  dialog: {},
  clipboard: {},
  nativeTheme: { on: () => undefined },
  screen: { on: () => undefined, getAllDisplays: () => [] },
  session: {},
  webContents: {}
}))

import { daemonStopCauseOf } from '../src/cli/daemonDiagnostics'
import { readStopRequest } from '../src/cli/mmsRuntime'
import { attachServiceHandover, createAppRestart, type AppRestart } from '../src/main/appRestart'
import { currentDaemonIdentity } from '../src/cli/daemonShutdown'
import { registerGuiIpc, type GuiIpcServices } from '../src/main/ipc/registerGuiIpc'
import { GuiMmsController } from '../src/main/mms/GuiMmsController'
import { PresentationState } from '../src/main/mms/PresentationState'
import type { QuitWindow } from '../src/main/trayQuit'
import { WindowRoles } from '../src/main/windows/windowRoles'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { scriptTurns } from './run/scriptTurns'

const homes: string[] = []
const cleanup: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn().catch(() => undefined)
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
  delete process.env.MOUSSE_HOME
  vi.restoreAllMocks()
})

function newHome(name: string): string {
  const home = mkdtempSync(join(tmpdir(), name))
  homes.push(home)
  return home
}

/** A service in this process, holding `home` and published as ready, the way `mousse-cli service run` publishes it. */
async function startService(home: string) {
  process.env.MOUSSE_HOME = home
  const mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'daemon' })
  await mms.start()
  const token = mms.getOwnerLease()!.owner.token
  const server = new MmsProtocolServer({ mms, ownerToken: token, version: 'test' })
  const endpoint = await server.start()
  mms.getOwnerLease()?.setEndpoint(endpoint)
  let stopped = false
  // As `mousse-cli service run` does (`pollStop`): a stop request for this service ends it.
  const watch = setInterval(() => { if (readStopRequest(home, token)) void stop() }, 20)
  const stop = async () => {
    if (stopped) return
    stopped = true
    clearInterval(watch)
    await server.stop()
    await mms.stop()
  }
  cleanup.push(stop)
  return { mms, token, endpoint, stop }
}

/** A window that closes, or, with unsaved edits, stays open as its `beforeunload` keeps it. */
function window(opts: { unsaved?: boolean } = {}): QuitWindow & { destroyed: boolean } {
  const events = new EventEmitter()
  const contents = new EventEmitter()
  const win = {
    destroyed: false,
    isDestroyed: () => win.destroyed,
    show: () => undefined,
    focus: () => undefined,
    close: () => {
      if (opts.unsaved) {
        contents.emit('will-prevent-unload')
        return
      }
      win.destroyed = true
      events.emit('closed')
    },
    once: (event: 'closed', listener: () => void) => events.once(event, listener),
    removeListener: (event: 'closed', listener: () => void) => events.removeListener(event, listener),
    webContents: {
      once: (event: 'will-prevent-unload', listener: () => void) => contents.once(event, listener),
      removeListener: (event: 'will-prevent-unload', listener: () => void) => contents.removeListener(event, listener)
    }
  }
  return win
}

/** The old app: its restart, its connection to the service, and what it asked Electron to do. */
function oldApp(gui: GuiMmsController, windows: QuitWindow[], home: string) {
  const done = { relaunchArgs: null as string[] | null, quit: false }
  const restartApp = createAppRestart({
    windows: () => windows,
    argv: () => ['/Applications/Mousse.app/Contents/MacOS/Mousse', '--pill=hidden'],
    serviceIdentity: () => currentDaemonIdentity(home),
    relaunch: (args) => { done.relaunchArgs = args },
    shutdown: () => gui.stop(),
    quit: () => { done.quit = true }
  })
  return { restartApp, done }
}

/** The handler a window's request reaches, as main registers it. */
function ipcHandler(restartApp: AppRestart, channel: string): () => Promise<{ ok: boolean }> {
  handlers.clear()
  const inert = (base: object = {}): object => new Proxy(base, { get: (target, key) => key in target ? (target as Record<PropertyKey, unknown>)[key] : () => undefined })
  registerGuiIpc({ guiMms: inert({ on: () => undefined, request: async () => ({}), runWithSender: (_sender: unknown, run: () => unknown) => run() }), presentation: new PresentationState(), settings: inert(), browserView: inert(), repoRoot: '', restartApp } as unknown as GuiIpcServices, new WindowRoles())
  const handler = handlers.get(channel)
  expect(handler).toBeDefined()
  return () => handler!({ sender: { id: 1 } }) as Promise<{ ok: boolean }>
}

/**
 * The app's connection as a real launch makes it (it starts the service itself), with the daemon spawn replaced by a
 * service in this process. `failFirst` fails the first spawn.
 */
function launchedGui(home: string, opts: { failFirst?: boolean } = {}) {
  const gui = new GuiMmsController({ homeDir: home, systemdService: null, reconnectBaseMs: 10 })
  cleanup.push(() => gui.stop())
  gui.on('error', () => undefined)
  const spawned: Array<Awaited<ReturnType<typeof startService>>> = []
  let spawns = 0
  vi.spyOn(gui as unknown as { spawnDaemon: () => Promise<ChildProcess> }, 'spawnDaemon').mockImplementation(async () => {
    spawns += 1
    if (opts.failFirst && spawns === 1) throw new Error('the first spawn failed')
    const service = await startService(home)
    service.mms.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'test' } })
    scriptTurns(service.mms, async () => 'reply-after-restart')
    spawned.push(service)
    return { exitCode: null, signalCode: null } as unknown as ChildProcess
  })
  const next = (state: string) => new Promise<void>((resolve) => gui.on('state', (s) => { if (s === state) resolve() }))
  return { gui, spawned, attempts: () => spawns, next }
}

/** Electron's `app`, as far as the handover listens to it: a second launch's arguments arrive as `second-instance`. */
function electronApp() {
  const events = new EventEmitter()
  return {
    on: (event: 'second-instance', listener: (event: unknown, argv: string[]) => void) => events.on(event, listener),
    secondLaunch: (argv: string[]) => events.emit('second-instance', {}, argv)
  }
}

/** What the connection logs about service restarts (`gui-connection.log`). */
function restartsLogged(gui: GuiMmsController): Array<{ asked?: unknown }> & { next: () => Promise<{ asked?: unknown }> } {
  const waiters: Array<(fields: { asked?: unknown }) => void> = []
  const restarts = Object.assign([] as Array<{ asked?: unknown }>, {
    next: () => new Promise<{ asked?: unknown }>((resolve) => { waiters.push(resolve) })
  })
  gui.setConnectionLog({
    write: (event: string, fields?: Record<string, unknown>) => {
      if (event !== 'service.restart') return
      restarts.push(fields ?? {})
      for (const resolve of waiters.splice(0)) resolve(fields ?? {})
    }
  } as never)
  return restarts
}

const EXE = '/Applications/Mousse.app/Contents/MacOS/Mousse'

/** Resolves to `promise`'s value, or to 'still waiting' when it has not settled within ten seconds. */
const within = <T>(promise: Promise<T>) =>
  Promise.race([promise, new Promise((resolve) => setTimeout(resolve, 10_000, 'still waiting'))])

async function connectedGui(home: string, service: { endpoint: string; token: string }): Promise<GuiMmsController> {
  const gui = new GuiMmsController({ homeDir: home, disableAutoStart: true, endpointOverride: service.endpoint, ownerTokenOverride: service.token })
  cleanup.push(() => gui.stop())
  await gui.start()
  return gui
}

describe('Restart service on the Local Network notice', () => {
  it('the relaunched app restarts the service with no window at all, even when its first start fails', async () => {
    const home = newHome('mousse-restart-service-')
    const first = await startService(home)
    const gui1 = await connectedGui(home, first)
    const { restartApp, done } = oldApp(gui1, [window(), window()], home)

    expect(await ipcHandler(restartApp, 'lanAccess:restartService')()).toEqual({ ok: true })
    expect(done.quit).toBe(true)
    // The old app quit without stopping the service: had the new app never launched, it would still be running.
    expect(readStopRequest(home, first.token)).toBeNull()

    // The relaunched app, as main starts it: its arguments are read at once, and the handover runs once the connection
    // exists. Its window never loads (as when `loadFile` fails), and nothing here calls `start()`.
    const handover = attachServiceHandover({ app: electronApp(), argv: [EXE, ...done.relaunchArgs!], log: () => undefined })
    const launched = launchedGui(home, { failFirst: true })
    const ready = launched.next('ready')
    handover.connect(launched.gui)

    expect(await within(ready)).toBeUndefined()
    expect(launched.attempts()).toBe(2)
    expect(daemonStopCauseOf(readStopRequest(home, first.token)!.reason!)).toBe('requested')
    const second = launched.spawned[0]
    expect(second.token).not.toBe(first.token)

    const thread = second.mms.threads.createThread('After restart')
    await launched.gui.request('orchestrator.send', { threadId: thread.id, content: 'hello after restart' })
    await vi.waitFor(() => {
      expect(second.mms.orchestrator.getMessages(thread.id).some((m) => m.content === 'reply-after-restart')).toBe(true)
    })
  })

  it('a launch that started first (the Dock) and is already connected restarts the service when the relaunch reaches it', async () => {
    const home = newHome('mousse-restart-second-')
    const first = await startService(home)
    const identity = currentDaemonIdentity(home)!
    const app = electronApp()
    const launched = launchedGui(home)
    const handover = attachServiceHandover({ app, argv: [EXE], log: () => undefined })
    await launched.gui.start()
    handover.connect(launched.gui)
    expect(launched.attempts()).toBe(0)

    // The relaunch lost the single-instance race; its arguments arrive as a second instance's.
    const reconnected = new Promise<void>((resolve) => launched.gui.on('resnapshot', () => resolve()))
    app.secondLaunch([EXE, `--restart-service=${identity}`])
    expect(await within(reconnected)).toBeUndefined()
    expect(daemonStopCauseOf(readStopRequest(home, first.token)!.reason!)).toBe('requested')
    expect(launched.spawned).toHaveLength(1)
    expect(launched.spawned[0].token).not.toBe(first.token)
    await expect(launched.gui.request('threads.list')).resolves.toBeDefined()
  })

  it('a second flagged launch during the handover replaces the old service once, and never stops its replacement', async () => {
    const home = newHome('mousse-restart-twice-')
    const first = await startService(home)
    const args = [EXE, `--restart-service=${currentDaemonIdentity(home)!}`]
    const app = electronApp()
    const handover = attachServiceHandover({ app, argv: args, log: () => undefined })
    const launched = launchedGui(home)
    const restarts = restartsLogged(launched.gui)
    const ready = launched.next('ready')
    handover.connect(launched.gui)
    app.secondLaunch(args)
    expect(await within(ready)).toBeUndefined()
    app.secondLaunch(args)

    const second = launched.spawned[0]
    expect(readStopRequest(home, first.token)).not.toBeNull()
    expect(readStopRequest(home, second.token)).toBeNull()
    expect(launched.spawned).toHaveLength(1)
    expect(restarts).toHaveLength(1)
    await expect(launched.gui.request('threads.list')).resolves.toBeDefined()
  })

  it('a flag that arrives after a launch found the old service gone and started a fresh one leaves the fresh one alone', async () => {
    const home = newHome('mousse-restart-late-')
    const first = await startService(home)
    const oldIdentity = currentDaemonIdentity(home)!
    await first.stop()

    // An ordinary launch (the Dock) finds no service and starts one.
    const app = electronApp()
    const launched = launchedGui(home)
    const handover = attachServiceHandover({ app, argv: [EXE], log: () => undefined })
    await launched.gui.start()
    handover.connect(launched.gui)
    const fresh = launched.spawned[0]
    const restarts = restartsLogged(launched.gui)

    // The relaunch that named the old service arrives late.
    const handled = restarts.next()
    app.secondLaunch([EXE, `--restart-service=${oldIdentity}`])
    expect(await within(handled)).toEqual({ reason: 'requested-local-network-restart', asked: false })
    await expect(launched.gui.request('threads.list')).resolves.toBeDefined()
    expect(readStopRequest(home, fresh.token)).toBeNull()
    expect(launched.spawned).toHaveLength(1)
  })

  it('a window kept open by unsaved edits ends the restart, with the app still connected and nothing restarted', async () => {
    const home = newHome('mousse-restart-kept-')
    const first = await startService(home)
    const gui = await connectedGui(home, first)
    const { restartApp, done } = oldApp(gui, [window(), window({ unsaved: true })], home)

    expect(await ipcHandler(restartApp, 'lanAccess:restartService')()).toEqual({ ok: false })
    expect(done.relaunchArgs).toBeNull()
    expect(done.quit).toBe(false)
    expect(readStopRequest(home, first.token)).toBeNull()
    await expect(gui.request('threads.list')).resolves.toBeDefined()
  })

  it("the app's own restart relaunches without restarting the service", async () => {
    const home = newHome('mousse-restart-app-')
    const first = await startService(home)
    const gui = await connectedGui(home, first)
    const { restartApp, done } = oldApp(gui, [window()], home)

    expect(await ipcHandler(restartApp, 'app:restart')()).toEqual({ ok: true })
    const relaunched = await connectedGui(home, first)
    attachServiceHandover({ app: electronApp(), argv: [EXE, ...done.relaunchArgs!], log: () => undefined }).connect(relaunched)
    await expect(relaunched.request('threads.list')).resolves.toBeDefined()
    expect(readStopRequest(home, first.token)).toBeNull()
  })
})

describe('the first start of the service at a launch', () => {
  it('is tried again by the main process when it fails, with no window and nothing that asks for it', async () => {
    const launched = launchedGui(newHome('mousse-first-start-'), { failFirst: true })
    const ready = launched.next('ready')
    await expect(launched.gui.start()).rejects.toThrow()
    expect(await within(ready)).toBeUndefined()
    expect(launched.attempts()).toBe(2)
    await expect(launched.gui.request('threads.list')).resolves.toBeDefined()
  })
})

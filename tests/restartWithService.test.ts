/**
 * "Restart service" on the macOS Local Network notice restarts the app and its background service together, and
 * never leaves the person with an app or a service that is gone.
 *
 * Inputs:
 * - which restart: the notice's button (`lanAccess:restartService`) or the app's own restart (`app:restart`);
 * - the windows: all close, or one stays open with unsaved edits (its `beforeunload`);
 * - the new app: launches (and stops the old service), or never launches;
 * - the next service: starts, or its first start fails.
 *
 * The old app never stops the service: the relaunched app does. So a restart that a window holds back, or a new app
 * that never launches, leaves the service running, and a relaunched app whose first start fails keeps trying itself.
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
import { publishOwnRuntimeRecord, readStopRequest } from '../src/cli/mmsRuntime'
import { createAppRestart, stopServiceAfterRelaunch, type AppRestart } from '../src/main/appRestart'
import { registerGuiIpc, type GuiIpcServices } from '../src/main/ipc/registerGuiIpc'
import { GuiMmsController } from '../src/main/mms/GuiMmsController'
import { PresentationState } from '../src/main/mms/PresentationState'
import type { QuitWindow } from '../src/main/trayQuit'
import { WindowRoles } from '../src/main/windows/windowRoles'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { scriptTurns } from './net/bridge/hub/fixture'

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
  publishOwnRuntimeRecord(home, { ownerToken: token, version: 'test', ownerKind: 'daemon' })
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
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
function oldApp(gui: GuiMmsController, windows: QuitWindow[]) {
  const done = { relaunchArgs: null as string[] | null, quit: false }
  const restartApp = createAppRestart({
    windows: () => windows,
    argv: () => ['/Applications/Mousse.app/Contents/MacOS/Mousse', '--pill=hidden'],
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

async function connectedGui(home: string, service: { endpoint: string; token: string }): Promise<GuiMmsController> {
  const gui = new GuiMmsController({ homeDir: home, disableAutoStart: true, endpointOverride: service.endpoint, ownerTokenOverride: service.token })
  cleanup.push(() => gui.stop())
  await gui.start()
  return gui
}

describe('Restart service on the Local Network notice', () => {
  it('restarts the service through the relaunched app, which starts the next one even when its first start fails', async () => {
    const home = newHome('mousse-restart-service-')
    const first = await startService(home)
    const gui1 = await connectedGui(home, first)
    const { restartApp, done } = oldApp(gui1, [window(), window()])

    expect(await ipcHandler(restartApp, 'lanAccess:restartService')()).toEqual({ ok: true })
    expect(done.quit).toBe(true)
    expect(done.relaunchArgs).not.toBeNull()
    // The old app quit without stopping the service: had the new app never launched, it would still be running.
    expect(readStopRequest(home, first.token)).toBeNull()

    // The relaunched app, with the arguments the old one gave it.
    expect(await stopServiceAfterRelaunch(home, ['/Applications/Mousse.app/Contents/MacOS/Mousse', ...done.relaunchArgs!])).toBe(true)
    const stop = readStopRequest(home, first.token)
    expect(stop?.reason).toBeDefined()
    expect(daemonStopCauseOf(stop!.reason!)).toBe('requested')

    const gui2 = new GuiMmsController({ homeDir: home, systemdService: null, reconnectBaseMs: 10 })
    cleanup.push(() => gui2.stop())
    let second: Awaited<ReturnType<typeof startService>> | undefined
    let spawns = 0
    vi.spyOn(gui2 as unknown as { spawnDaemon: () => Promise<ChildProcess> }, 'spawnDaemon').mockImplementation(async () => {
      spawns += 1
      if (spawns === 1) throw new Error('the first spawn failed')
      second = await startService(home)
      second.mms.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'test' } })
      scriptTurns(second.mms, async () => 'reply-after-restart')
      return { exitCode: null, signalCode: null } as unknown as ChildProcess
    })
    const ready = new Promise<void>((resolve) => gui2.on('state', (state) => { if (state === 'ready') resolve() }))
    gui2.on('error', () => undefined)

    // The new app's start waits for the old service to leave, then its first spawn fails. Nothing here starts it again.
    const firstStart = gui2.start()
    await first.stop()
    await expect(firstStart).rejects.toThrow('the first spawn failed')
    const outcome = await Promise.race([ready.then(() => 'ready'), new Promise((resolve) => setTimeout(resolve, 10_000, 'still down'))])
    expect(outcome).toBe('ready')
    expect(second!.token).not.toBe(first.token)

    const thread = second!.mms.threads.createThread('After restart')
    await gui2.request('orchestrator.send', { threadId: thread.id, content: 'hello after restart' })
    await vi.waitFor(() => {
      expect(second!.mms.orchestrator.getMessages(thread.id).some((m) => m.content === 'reply-after-restart')).toBe(true)
    })
  })

  it('a window kept open by unsaved edits ends the restart, with the app still connected and nothing restarted', async () => {
    const home = newHome('mousse-restart-kept-')
    const first = await startService(home)
    const gui = await connectedGui(home, first)
    const { restartApp, done } = oldApp(gui, [window(), window({ unsaved: true })])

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
    const { restartApp, done } = oldApp(gui, [window()])

    expect(await ipcHandler(restartApp, 'app:restart')()).toEqual({ ok: true })
    expect(await stopServiceAfterRelaunch(home, ['/Applications/Mousse.app/Contents/MacOS/Mousse', ...done.relaunchArgs!])).toBe(false)
    expect(readStopRequest(home, first.token)).toBeNull()
  })
})

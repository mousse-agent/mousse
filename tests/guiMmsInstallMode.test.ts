/**
 * While an update installs, the window client must never start or reconnect to the background service: a service
 * started then runs the old executable and keeps the installer from replacing it.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GuiMmsController } from '../src/main/mms/GuiMmsController'

function fakeWindow(id: number): WebContents {
  return Object.assign(new EventEmitter(), { id, isDestroyed: () => false }) as unknown as WebContents
}

interface Internals {
  spawnDaemon: () => Promise<unknown>
  connectOnce: () => Promise<unknown>
}

describe('GuiMmsController while an update installs', () => {
  const homes: string[] = []
  const newHome = (): string => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-gui-install-'))
    homes.push(home)
    return home
  }

  afterEach(() => {
    vi.restoreAllMocks()
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  })

  it('a window request after the service exited starts it again after a plain stop, but not in install mode', async () => {
    const gui = new GuiMmsController({ homeDir: newHome() })
    const internals = gui as unknown as Internals
    const spawn = vi.spyOn(internals, 'spawnDaemon').mockRejectedValue(new Error('spawned'))
    const window = fakeWindow(41)

    // What happened before: stop() re-arms the controller, so the next window request spawns the service. It waits
    // while the controller tries again, and an install ends that wait.
    await gui.stop()
    const waiting = expect(gui.runWithSender(window, () => gui.request('threads.list'))).rejects.toThrow('spawned')
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1))

    await gui.stopForInstall()
    await waiting
    expect(gui.installingUpdate).toBe(true)
    await expect(gui.runWithSender(window, () => gui.request('threads.list'))).rejects.toThrow('installing an update')
    await expect(gui.request('threads.list')).rejects.toThrow('installing an update')
    await expect(gui.start()).rejects.toThrow('installing an update')
    // Quitting for the installer stops the controller again; that must not re-arm it.
    await gui.stop()
    await expect(gui.runWithSender(window, () => gui.request('threads.list'))).rejects.toThrow('installing an update')
    expect(spawn).toHaveBeenCalledTimes(1)

    // The installer could not start: Mousse carries on and may start its service again.
    gui.resumeAfterInstall()
    await expect(gui.start()).rejects.toThrow('spawned')
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it("an update install that fails after the tray's Quit does not bring the service back", async () => {
    const gui = new GuiMmsController({ homeDir: newHome() })
    const spawn = vi.spyOn(gui as unknown as Internals, 'spawnDaemon').mockRejectedValue(new Error('spawned'))
    await gui.stopForQuit()
    // An install already under way stops the client for itself, its installer does not start, and it recovers.
    await gui.stopForInstall()
    gui.resumeAfterInstall()
    await expect(gui.start()).rejects.toThrow('stopped')
    await expect(gui.runWithSender(fakeWindow(43), () => gui.request('threads.list'))).rejects.toThrow('stopped')
    expect(spawn).not.toHaveBeenCalled()
  })
})

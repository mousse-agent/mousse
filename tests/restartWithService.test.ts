/**
 * Full relaunch path used by "Restart service" on macOS Local Network notice (`stopServiceForQuit` with a `requested`
 * stop reason, followed by relaunch starting a fresh service and connecting a fresh GUI controller):
 * - Stops the old service with a `requested` stop cause (so eligible turns resume under #3613), never `quit`.
 * - After relaunch, the GUI connects to the replacement service and completes a real turn.
 * - If the first replacement attempt fails to start, the next attempt still starts and connects a live service.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { daemonStopCauseOf } from '../src/cli/daemonDiagnostics'
import { readStopRequest } from '../src/cli/mmsRuntime'
import { GuiMmsController } from '../src/main/mms/GuiMmsController'
import { stopServiceForQuit } from '../src/main/mms/stopServiceForQuit'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { scriptTurns } from './net/bridge/hub/fixture'

const homes: string[] = []
const cleanup: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn().catch(() => undefined)
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
  delete process.env.MOUSSE_HOME
})

async function startService(home: string) {
  process.env.MOUSSE_HOME = home
  const mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'daemon' })
  await mms.start()
  const token = mms.getOwnerLease()!.owner.token
  const server = new MmsProtocolServer({ mms, ownerToken: token, version: 'test' })
  const endpoint = await server.start()
  mms.getOwnerLease()?.setEndpoint(endpoint)
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    await server.stop()
    await mms.stop()
  }
  cleanup.push(stop)
  return { mms, server, token, endpoint, stop }
}

describe('full relaunch restart with requested service stop', () => {
  it('stops the old service with a requested cause, connects a fresh GUI to the replacement, and completes a turn', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-full-restart-'))
    homes.push(home)

    const first = await startService(home)
    const gui1 = new GuiMmsController({
      homeDir: home,
      disableAutoStart: true,
      endpointOverride: first.endpoint,
      ownerTokenOverride: first.token
    })
    cleanup.push(() => gui1.stop())
    await gui1.start()

    // Exact call coordinatedRestart({ stopService: true, stopReason: 'requested-local-network-restart' }) makes.
    const reason = 'requested-local-network-restart'
    await stopServiceForQuit(gui1, home, { reason })

    const stopReq = readStopRequest(home, first.token)
    expect(stopReq?.reason).toBe(reason)
    expect(daemonStopCauseOf(stopReq!.reason!)).toBe('requested')

    // Simulate the old service shutting down and the relaunched app starting a replacement service.
    await first.stop()

    const second = await startService(home)
    expect(second.token).not.toBe(first.token)
    second.mms.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'test' } })
    scriptTurns(second.mms, async () => 'reply-after-restart')

    const gui2 = new GuiMmsController({
      homeDir: home,
      disableAutoStart: true,
      endpointOverride: second.endpoint,
      ownerTokenOverride: second.token
    })
    cleanup.push(() => gui2.stop())
    await gui2.start()

    const thread = second.mms.threads.createThread('After restart')
    await gui2.request('orchestrator.send', { threadId: thread.id, content: 'hello after restart' })
    await vi.waitFor(() => {
      const messages = second.mms.orchestrator.getMessages(thread.id)
      expect(messages.some((m) => m.content === 'reply-after-restart')).toBe(true)
    })
  })

  it('recovers when the first replacement start fails', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-full-restart-fail-'))
    homes.push(home)

    const first = await startService(home)
    const gui1 = new GuiMmsController({
      homeDir: home,
      disableAutoStart: true,
      endpointOverride: first.endpoint,
      ownerTokenOverride: first.token
    })
    cleanup.push(() => gui1.stop())
    await gui1.start()

    await stopServiceForQuit(gui1, home, { reason: 'requested-local-network-restart' })
    await first.stop()

    // First replacement attempt fails to start (no service left yet).
    let attempts = 0
    const startReplacement = async () => {
      attempts += 1
      if (attempts === 1) throw new Error('replacement failed to start')
      return startService(home)
    }
    await expect(startReplacement()).rejects.toThrow('replacement failed to start')

    // Retry starts a live replacement service and the GUI connects cleanly.
    const second = await startReplacement()
    const gui2 = new GuiMmsController({
      homeDir: home,
      disableAutoStart: true,
      endpointOverride: second.endpoint,
      ownerTokenOverride: second.token
    })
    cleanup.push(() => gui2.stop())
    await gui2.start()
    const thread = second.mms.threads.createThread('Recovered')
    const snap = await gui2.snapshotThread(thread.id)
    expect(snap.messages).toEqual([])
  })
})

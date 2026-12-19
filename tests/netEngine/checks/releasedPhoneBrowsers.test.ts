/**
 * What released phones (mousse-client main) need from a computer to show and use its Browser panels, a thread's and a
 * bot's, checked against a real computer here: each row they gate on, at the version they need, as `net.info` gives
 * it, and both view streams they open. Removing any of them here hides a panel, or its control, on every such phone.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../../src/shared/net'
import { parseQualifiedId } from '../../../src/shared/threadRef'
import { Channel } from '../../../src/mms/netEngine/session/transport'
import type { EngineMessage } from '../../../src/mms/netEngine/session/frame'
import { Fabric, step, type Computer } from './harness'

describe('the Browser panels of released phones', () => {
  const fabric = new Fabric()
  let owner: Computer
  let viewer: Computer
  let ownerOnViewer: NodeId
  let threadId: string
  let botId: string

  beforeAll(async () => {
    owner = await fabric.computer('owner')
    viewer = await fabric.computer('viewer')
    const paired = await fabric.pair(owner, viewer)
    ownerOnViewer = paired.ownerOnCaller
    await fabric.settle()
    await fabric.connect(viewer, ownerOnViewer)
    const node = ownerOnViewer
    const project = await step(undefined, () => viewer.dispatch('projects.open', { node, path: fabric.folder() }))
    const created = await step(undefined, () => viewer.dispatch('threads.create', { node, name: 'Shop', projectId: (project.project ?? project).id }))
    threadId = parseQualifiedId((created.thread ?? created).id as string)!.id
    vi.spyOn(owner.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
    botId = (await owner.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Keeper', description: 'keeper', clientRequestId: 'phone-browser-bot' })).bot.id
    owner.mms.botDeviceAccess.set(botId, { mode: 'chosen', nodes: [paired.callerOnOwner] })
  }, 300_000)
  afterAll(() => fabric.close(), 60_000)

  it('offers every row a released phone gates its Browser panels on, in net.info as it reads it', async () => {
    const info = await viewer.mms.netEngine.client(ownerOnViewer).rpc('net.info', {}, { id: newId('rpc'), deadlineMs: 10_000 }) as { routed?: Record<string, number>; bots?: Record<string, number> }
    const routed = info.routed ?? {}
    const bots = info.bots ?? {}
    // A thread's panel (mousse-client `src/connection/threadPanels.ts`): it shows only if every `PANEL_ROWS.browser` row
    // is listed (:434-437, read at :580); control needs `BROWSER_CONTROL_ROWS` (:429, :670); tabs `BROWSER_TAB_ROW`
    // (:431, :707); focus-checked typing `browser.view.send` at `BROWSER_FOCUS_CHECKS_VERSION` 2 (:426, :665).
    for (const row of ['browser.view.get', 'browser.view.hold', 'browser.view.resume', 'browser.view.send', 'browser.view.tab']) expect(routed[row], row).toBeGreaterThanOrEqual(1)
    expect(routed['browser.view.send']).toBeGreaterThanOrEqual(2)
    // A bot's panel (mousse-client `src/connection/botBrowser.ts`): `BOT_BROWSER_VIEW_ROWS` (:21, read by `offered` at
    // :70); `BOT_BROWSER_CONTROL_ROWS` (:22, :85); `BOT_BROWSER_TAB_ROW` (:27); `bots.browser.send` at
    // `BOT_BROWSER_FOCUS_CHECKS_VERSION` 2 (:32, :90). Each is read from `net.info.bots`, a missing row as 0.
    for (const row of ['bots.browser.get', 'bots.browser.hold', 'bots.browser.resume', 'bots.browser.send', 'bots.browser.tab']) expect(bots[row], row).toBeGreaterThanOrEqual(1)
    expect(bots['bots.browser.send']).toBeGreaterThanOrEqual(2)
  }, 60_000)

  it('accepts both view streams a released phone opens: a thread’s browser.watch on mousse.rpc, a bot’s watch on mousse.botview', async () => {
    const list = vi.spyOn(owner.mms.browserHost, 'listTabs').mockResolvedValue([])
    const connection = viewer.mms.netEngine.client(ownerOnViewer).connection
    /** The first answer to a watch sent first on a new stream (mousse-client `src/net/engine/threadView.ts:147`, :176-185). */
    const first = (channel: Channel, watch: Record<string, unknown>): Promise<EngineMessage['header']> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('No answer to the watch')), 15_000)
        channel.onMessage((message) => {
          clearTimeout(timer)
          resolve(message.header)
          channel.end()
        })
        channel.onEnd((reason) => reject(new Error(`The stream ended: ${reason}`)))
        channel.send(watch)
      })
    try {
      const thread = await first(new Channel(connection.open('mousse.rpc', 'routed.browser.view.stream')),
        { t: 'browser.watch', threadId, watchId: 'w1', width: 400, fps: 2, acks: 1, viewId: 'v1', page: { width: 390, height: 700, scale: 3 } })
      expect(thread).toMatchObject({ t: 'view', browser: { open: false } })
      const bot = await first(new Channel(connection.open('mousse.botview')), { t: 'watch', botId, watchId: 'w2', width: 400, fps: 2, acks: 1, viewId: 'v2' })
      expect(bot).toMatchObject({ t: 'view', browser: { open: false } })
    } finally {
      list.mockRestore()
    }
  }, 60_000)
})

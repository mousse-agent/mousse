/**
 * A window watching and using the browser of a thread on another computer (issue #2726), as a bot's remote browser is
 * shown (`threads.remote.browserView`, `threads.remote.browserControl`), over the thread's own wire between two daemons:
 * a view stream on the thread's lane whose first message is a `browser.watch`, and the routed rows `browser.view.hold`
 * and `send`. A tap whose reply is lost is never sent again.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { parseQualifiedId } from '../../../src/shared/threadRef'
import { Fabric, codeOf, step, type Computer } from './harness'

describe('a window’s view of a thread’s browser on another computer', () => {
  const fabric = new Fabric()
  let owner: Computer
  let viewer: Computer
  let ownerOnViewer: NodeId
  let threadId: string

  const refused = async (call: Promise<unknown>): Promise<{ code?: string }> => {
    try {
      await call
    } catch (error) {
      const code = (error as { code?: unknown }).code
      return { code: typeof code === 'string' ? code : codeOf(error) }
    }
    throw new Error('The call was not refused.')
  }
  /** The thread browser calls the viewer's app sent the owner since `from`, by method. */
  const sent = (from: number): string[] =>
    fabric.crossed
      .slice(from)
      .filter((row) => row.from === viewer.endpoint && row.header.t === 'call' && String(row.header.method).startsWith('routed.browser.view.'))
      .map((row) => String(row.header.method))

  beforeAll(async () => {
    owner = await fabric.computer('owner')
    viewer = await fabric.computer('viewer')
    ;({ ownerOnCaller: ownerOnViewer } = await fabric.pair(owner, viewer))
    await fabric.settle()
    await fabric.connect(viewer, ownerOnViewer)
    const node = ownerOnViewer
    const project = await step(undefined, () => viewer.dispatch('projects.open', { node, path: fabric.folder() }))
    const created = await step(undefined, () => viewer.dispatch('threads.create', { node, name: 'Shop', projectId: (project.project ?? project).id }))
    threadId = (created.thread ?? created).id as string
  }, 300_000)
  afterAll(() => fabric.close(), 60_000)

  it('carries a thread’s browser between two daemons, takes it, and never resends a tap after losing its reply', async () => {
    const host = owner.mms.browserHost
    const plain = parseQualifiedId(threadId)!.id
    const tabId = 'live-tab'
    const documentVersion = 2
    const data = Buffer.alloc(90_000, 7)
    Buffer.from([0xff, 0xd8, 0xff]).copy(data)
    const list = vi.spyOn(host, 'listTabs').mockResolvedValue([{
      id: tabId, threadId: plain, documentVersion, title: 'Checkout', url: 'https://example.test/cart',
      loading: false, canGoBack: false, canGoForward: false
    }])
    const capture = vi.spyOn(host, 'captureFrame').mockResolvedValue({
      tabId, threadId: plain, documentVersion, data: data.toString('base64'), width: 800, height: 600, mimeType: 'image/jpeg',
      viewport: { width: 400, height: 300 }
    })
    const input = vi.spyOn(host, 'sendInput').mockResolvedValue({ tabId, threadId: plain, documentVersion })
    const view = () => viewer.dispatch('threads.remote.browserView', { threadId })
    try {
      const initial = await view()
      expect(initial.tabs).toEqual([{ id: tabId, title: 'Checkout' }])
      expect(initial.frame).toMatchObject({ tabId, mimeType: 'image/jpeg', width: 800, height: 600, control: { held: false } })
      expect(Buffer.from(initial.frame.data, 'base64').equals(data)).toBe(true)
      const target = { threadId, tabId, documentVersion: initial.frame.documentVersion }
      const held = await viewer.dispatch('threads.remote.browserControl', { ...target, op: 'take', epoch: initial.frame.control.epoch })
      expect(held.held).toBe(true)
      expect(host.controls.get(tabId)!.current.kind).toBe('human')
      await vi.waitFor(async () => expect((await view()).frame.control).toEqual({ epoch: held.epoch, held: true }), { timeout: 10_000 })
      const from = fabric.crossed.length
      let dropped = false
      fabric.decide = (row) => {
        if (row.from !== owner.endpoint || row.method !== 'routed.browser.view.send' || row.header.t !== 'result') return
        fabric.decide = undefined
        dropped = true
        viewer.kill()
        return 'drop'
      }
      const reply = refused(viewer.dispatch('threads.remote.browserControl', { ...target, op: 'input', epoch: held.epoch, input: { kind: 'click', x: 0.25, y: 0.5 } }))
      await vi.waitFor(() => expect(dropped).toBe(true), { timeout: 10_000 })
      await fabric.restartHelper(viewer)
      await fabric.connect(viewer, ownerOnViewer)
      expect(await reply).toMatchObject({ code: 'computer_offline' })
      // Sent once, landed once, at the page's own place: never sent again.
      expect(sent(from).filter((method) => method === 'routed.browser.view.send')).toHaveLength(1)
      expect(input).toHaveBeenCalledTimes(1)
      expect(input.mock.calls[0]![3]).toEqual({ kind: 'click', x: 0.25, y: 0.5 })
    } finally {
      fabric.decide = undefined
      input.mockRestore()
      capture.mockRestore()
      list.mockRestore()
      host.controls.reconcile([])
    }
  }, 90_000)
})

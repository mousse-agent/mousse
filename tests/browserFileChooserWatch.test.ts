import { describe, expect, it } from 'vitest'
import { watchAgentChoosers, withChooserGuidance, FILE_CHOOSER_GUIDANCE } from '../src/browser-worker/action/fileChooser'
import type { CdpEventListener, CdpTransport } from '../src/browser-worker/cdp/transport'

/** A CDP port that records what is sent and lets the test raise `Page.fileChooserOpened` on a session. */
function fakeCdp(options: { failEnable?: boolean } = {}) {
  const listeners = new Set<CdpEventListener>()
  const sent: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = []
  const cdp: CdpTransport & { connected: boolean } = {
    connected: true,
    async send(method, params, sendOptions) {
      sent.push({ method, params, sessionId: sendOptions?.sessionId })
      if (options.failEnable && params?.enabled === true) throw new Error('Target closed')
      return {} as never
    },
    on(event, listener) { if (event === 'Page.fileChooserOpened') listeners.add(listener) },
    off(event, listener) { if (event === 'Page.fileChooserOpened') listeners.delete(listener) }
  }
  const open = (sessionId: string | undefined, backendNodeId = 7, frameId?: string) => { for (const listener of [...listeners]) listener({ backendNodeId, mode: 'selectSingle', ...(frameId ? { frameId } : {}) }, sessionId) }
  return { cdp, sent, open, listeners }
}

describe('an agent step\'s file-chooser watch', () => {
  it('turns interception on for the step\'s sessions and off when it stops', async () => {
    const { cdp, sent, listeners } = fakeCdp()
    const watch = await watchAgentChoosers(cdp, { sessionIds: ['', 'frame-1'] })
    await watch.stop()
    expect(sent.map((entry) => [entry.sessionId, entry.params])).toEqual([
      ['', { enabled: true, cancel: true }], ['frame-1', { enabled: true, cancel: true }],
      ['', { enabled: false }], ['frame-1', { enabled: false }]
    ])
    expect(listeners.size).toBe(0)
  })

  it('counts only its own sessions\' choosers, and none after it stopped', async () => {
    const { cdp, sent, open } = fakeCdp()
    const watch = await watchAgentChoosers(cdp, { sessionIds: [''] })
    open(undefined)
    open('another-tab')
    expect(watch.opened).toBe(1)
    await watch.stop()
    // A stray chooser after the step: nothing answers it from here, and nothing waits on it.
    open(undefined)
    expect(watch.opened).toBe(1)
    expect(await watch.take(1_000)).toBeUndefined()
    expect(sent.filter((entry) => entry.method !== 'Page.setInterceptFileChooserDialog')).toEqual([])
  })

  it('hands an upload the chooser its click opens, or nothing once the wait or the step ends', async () => {
    const { cdp, open } = fakeCdp()
    const watch = await watchAgentChoosers(cdp, { sessionIds: [''], upload: { sessionId: '' } })
    const taken = watch.take(1_000)
    open(undefined, 42)
    expect(await taken).toEqual({ backendNodeId: 42, mode: 'selectSingle', sessionId: '' })
    expect(await watch.take(10)).toBeUndefined()
    const pending = watch.take(60_000)
    await watch.stop()
    expect(await pending).toBeUndefined()
  })

  it('leaves interception on for a person who holds the tab\'s chooser, and never throws on a gone tab', async () => {
    const held = fakeCdp()
    const watch = await watchAgentChoosers(held.cdp, { sessionIds: [''], keep: () => true })
    await watch.stop()
    expect(held.sent.map((entry) => entry.params)).toEqual([{ enabled: true, cancel: true }])

    const gone = fakeCdp()
    const goneWatch = await watchAgentChoosers(gone.cdp, { sessionIds: [''] })
    gone.cdp.connected = false
    await expect(goneWatch.stop()).resolves.toBeUndefined()

    const refused = fakeCdp({ failEnable: true })
    await expect(watchAgentChoosers(refused.cdp, { sessionIds: [''] })).rejects.toThrow('Target closed')
    expect(refused.listeners.size).toBe(0)
  })

  it('adds the upload guidance to a step that opened a chooser, never to an upload', async () => {
    const { cdp, open } = fakeCdp()
    const watch = await watchAgentChoosers(cdp, { sessionIds: [''] })
    expect(withChooserGuidance(undefined, { type: 'click' }, watch)).toBeUndefined()
    open(undefined)
    expect(withChooserGuidance(undefined, { type: 'click' }, watch)).toBe(FILE_CHOOSER_GUIDANCE)
    expect(withChooserGuidance('Expected state was not observed', { type: 'click' }, watch)).toBe(`Expected state was not observed. ${FILE_CHOOSER_GUIDANCE}`)
    expect(withChooserGuidance(undefined, { type: 'upload' }, watch)).toBeUndefined()
  })

  it('gives an upload only its own frame\'s chooser, and closes the page\'s around it', async () => {
    const { cdp, sent, open } = fakeCdp()
    // The button is in a cross-site frame (its own session); the click also lets the page around it open a chooser.
    const watch = await watchAgentChoosers(cdp, { sessionIds: ['', 'frame-1'], upload: { sessionId: 'frame-1', frameId: 'F1' } })
    expect(sent.map((entry) => [entry.sessionId, entry.params])).toEqual([
      ['', { enabled: true, cancel: true }], ['frame-1', { enabled: true }]
    ])
    const taken = watch.take(1_000)
    open(undefined, 11, 'TOP')
    // A frame of the same site, in the frame's own session, opening one of its own.
    open('frame-1', 12, 'F2')
    open('frame-1', 13, 'F1')
    expect(await taken).toEqual({ backendNodeId: 13, mode: 'selectSingle', sessionId: 'frame-1' })
    expect(watch.opened).toBe(3)
    // The other frame's chooser in the upload's session is closed: its input hears cancel. The page's closed itself.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sent.filter((entry) => entry.method === 'DOM.resolveNode').map((entry) => [entry.sessionId, entry.params?.backendNodeId])).toEqual([['frame-1', 12]])
    await watch.stop()
  })
})

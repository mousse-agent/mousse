/**
 * A person at the desktop takes a tab over and hands it back through the profile's browser host connection
 * (`BrowserHostTransport.desktopControl`), on the same tab control as the agent and the phone: the current holder and
 * the epoch decide, a takeover cancels pending agent input, the surface going away leaves the interrupted run paused,
 * and the host is told every change without run ids.
 */
import { describe, expect, it, vi } from 'vitest'
import { AgentBrowser } from '../src/mms/browser/AgentBrowser'
import { BrowserHostTransport } from '../src/mms/browser/BrowserHostTransport'
import { DomainRpcError } from '../src/mms/protocol/domainRegistry'
import type { BrowserHostDownstreamMessage, BrowserHostLiveTab } from '../src/shared/browserHostTransport'
import type { BrowserThreadFacts } from '../src/shared/nativeBrowser'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
const LEASE = 'bl_desktopwindowpage1'
const OTHER_LEASE = 'bl_desktopwindowpage2'

async function setup() {
  const threads: Record<string, BrowserThreadFacts> = { t: { id: 't' }, other: { id: 'other' }, old: { id: 'old', archivedAt: '2026-01-01' } }
  const transport = new BrowserHostTransport({ profileId: 'p1', authorizeThread: (id) => threads[id] })
  const tabs: BrowserHostLiveTab[] = [
    { id: 'tab', threadId: 't', url: '', title: '', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: 'agent', pageCount: 1 },
    { id: 'theirs', threadId: 'other', url: '', title: '', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: 'agent', pageCount: 1 },
    { id: 'archived', threadId: 'old', url: '', title: '', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: 'agent', pageCount: 1 }
  ]
  const pushed: BrowserHostDownstreamMessage[] = []
  const cancels: string[] = []
  const inputs: unknown[] = []
  let held: Promise<void> | undefined
  let release: (() => void) | undefined
  let listHeld: Promise<void> | undefined
  let listRelease: (() => void) | undefined
  let listsAsked = 0
  let waiting = 0
  const { hostSessionId } = transport.attach({
    connectionId: 'main', profileId: 'p1', profileEpoch: 1, lifetime: new AbortController().signal,
    emit: async (message) => {
      if (message.kind === 'control' || message.kind === 'target') {
        // As the real connection does: past eight messages on their way it refuses more.
        if (waiting >= 8) throw new DomainRpcError('resource_limit', 'Too many pending display frames')
        pushed.push(message)
        waiting += 1
        await Promise.resolve()
        waiting -= 1
        return
      }
      if (message.kind === 'cancel') {
        cancels.push(message.requestId)
        return
      }
      const { requestId } = message
      const ok = (result: unknown) => transport.respond('main', 'p1', 1, { hostSessionId, requestId, ok: true, result } as never)
      await Promise.resolve()
      if (message.op === 'listTabs') {
        listsAsked += 1
        if (listHeld) await listHeld
        ok({ tabs: tabs.map((tab) => ({ ...tab })) })
      }
      else if (message.op === 'captureFrame') ok({ frame: { tabId: message.params.tabId, threadId: message.params.threadId, documentVersion: 1, mimeType: 'image/png', data: PNG, width: 100, height: 100 } })
      else if (message.op === 'sendInput') {
        if (held) await held
        if (cancels.includes(requestId)) return
        inputs.push(message.params.input)
        ok({ input: { tabId: message.params.tabId, threadId: message.params.threadId, documentVersion: 1 } })
      }
    }
  })
  await transport.whenReconciled()
  const agent = new AgentBrowser({ host: transport })
  const caller = { threadId: 't', runId: 'run-1' }
  const signal = new AbortController().signal
  const desk = (op: 'take' | 'release', epoch: number, lease = LEASE, tabId = 'tab', threadId = 't') =>
    transport.desktopControl('main', 'p1', 1, { hostSessionId, lease, op, threadId, tabId, epoch, documentVersion: 1 })
  const end = (lease = LEASE) => transport.desktopControl('main', 'p1', 1, { hostSessionId, lease, op: 'end' })
  const epoch = () => transport.controls.get('tab')!.current.epoch
  const controlsOf = (tabId: string) => pushed.filter((message) => message.kind === 'control' && message.tabId === tabId)
  return {
    tabs, transport, agent, caller, signal, desk, end, epoch, pushed, controlsOf, inputs, cancels, hostSessionId,
    hold: () => { held = new Promise((resolve) => { release = resolve }) },
    unhold: () => { release?.(); held = undefined },
    holdList: () => { listHeld = new Promise((resolve) => { listRelease = resolve }) },
    unholdList: () => { listRelease?.(); listHeld = undefined },
    listsAsked: () => listsAsked
  }
}

describe('desktop takeover and hand-back', () => {
  it('hears that every tab is free when a run that had more tabs than fit in one go ends', async () => {
    const w = await setup()
    const ids = Array.from({ length: 12 }, (_, i) => `more-${i}`)
    w.tabs.push(...ids.map((id) => ({ ...w.tabs[0]!, id })))
    for (const id of ids) await w.agent.observe(w.caller, id, { mayAct: true, signal: w.signal })
    w.agent.runEnded(w.caller.runId)
    await vi.waitFor(() => expect(ids.map((id) => w.controlsOf(id).at(-1))).toEqual(ids.map(() => expect.objectContaining({ holder: 'idle' }))))
  })

  it('a takeover at the current epoch cancels pending agent input and holds the agent off; a stale one changes nothing', async () => {
    const w = await setup()
    await w.agent.observe(w.caller, 'tab', { mayAct: true, signal: w.signal })
    expect(w.controlsOf('tab').at(-1)).toMatchObject({ holder: 'agent' })
    expect(JSON.stringify(w.pushed)).not.toContain('run-1')

    await expect(w.desk('take', w.epoch() - 1)).rejects.toMatchObject({ code: 'conflict' })
    expect(w.transport.controls.get('tab')!.current.kind).toBe('agent')

    w.hold()
    const pending = w.agent.act(w.caller, 'tab', { kind: 'type', text: 'secret' }, w.signal)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const taken = await w.desk('take', w.epoch())
    expect(taken.control).toMatchObject({ tabId: 'tab', holder: 'person', lease: LEASE, interrupted: true })
    await expect(pending).rejects.toMatchObject({ code: 'person' })
    expect(w.cancels).toHaveLength(1)
    w.unhold()
    expect(w.inputs).toEqual([])
    expect(w.controlsOf('tab').at(-1)).toMatchObject({ holder: 'person', lease: LEASE })
    await expect(w.agent.act(w.caller, 'tab', { kind: 'key', key: 'Enter' }, w.signal)).rejects.toMatchObject({ code: 'observe_first' })
    expect((await w.agent.observe(w.caller, 'tab', { mayAct: true, signal: w.signal })).actionable).toBe(false)
    w.agent.runEnded('run-1')
    expect(w.controlsOf('tab').at(-1)).toMatchObject({ holder: 'person', lease: LEASE })
    expect(w.controlsOf('tab').at(-1)).not.toHaveProperty('interrupted')
  })

  it('a surface that goes away leaves the run paused until a person hands it back; the run\'s end frees the tab', async () => {
    const w = await setup()
    await w.agent.observe(w.caller, 'tab', { mayAct: true, signal: w.signal })
    await w.desk('take', w.epoch())
    await w.end()
    expect(w.transport.controls.get('tab')!.current.kind).toBe('paused')
    expect(w.controlsOf('tab').at(-1)).toMatchObject({ holder: 'paused' })
    // The ended lease holds nothing: it cannot hand back.
    await expect(w.desk('release', w.epoch())).rejects.toMatchObject({ code: 'connection_closed' })
    expect((await w.agent.observe(w.caller, 'tab', { mayAct: true, signal: w.signal })).actionable).toBe(false)
    // A new window page takes it over and hands it back: the run carries on.
    await w.desk('take', w.epoch(), OTHER_LEASE)
    await w.desk('release', w.epoch(), OTHER_LEASE)
    expect(w.transport.controls.get('tab')!.current).toMatchObject({ kind: 'agent', runId: 'run-1' })
    w.agent.runEnded('run-1')
    expect(w.controlsOf('tab').at(-1)).toMatchObject({ holder: 'idle' })
  })

  it('a take still reading the tab list when its surface ends is refused and leaves no holder', async () => {
    const w = await setup()
    await w.agent.observe(w.caller, 'tab', { mayAct: true, signal: w.signal })
    const before = w.epoch()
    const asked = w.listsAsked()
    w.holdList()
    const take = w.desk('take', before)
    // The take is waiting on the host's tab list when the window page goes away.
    await vi.waitFor(() => expect(w.listsAsked()).toBe(asked + 1))
    await w.end()
    w.unholdList()
    await expect(take).rejects.toMatchObject({ code: 'connection_closed' })
    expect(w.transport.controls.get('tab')!.current).toMatchObject({ kind: 'agent', runId: 'run-1', epoch: before })
    expect(w.controlsOf('tab').some((message) => message.kind === 'control' && message.holder === 'person')).toBe(false)
    // The ended surface never holds again, and the run carries on undisturbed.
    await expect(w.desk('take', before)).rejects.toMatchObject({ code: 'connection_closed' })
    await w.agent.act(w.caller, 'tab', { kind: 'key', key: 'Enter' }, w.signal)
    expect(w.inputs).toEqual([{ kind: 'key', key: 'Enter' }])
    // A new window page still takes over normally.
    expect((await w.desk('take', w.epoch(), OTHER_LEASE)).control).toMatchObject({ holder: 'person', lease: OTHER_LEASE })
  })

  it('a person on another device takes priority; the desktop is then held off as well', async () => {
    const w = await setup()
    await w.agent.observe(w.caller, 'tab', { mayAct: true, signal: w.signal })
    await w.desk('take', w.epoch())
    const phone = new AbortController()
    w.transport.controls.get('tab')!.takeOver(phone.signal, w.epoch())
    const last = w.controlsOf('tab').at(-1)
    expect(last).toMatchObject({ holder: 'person' })
    expect(last).not.toHaveProperty('lease')
    await expect(w.desk('release', w.epoch())).rejects.toMatchObject({ code: 'conflict' })
    // Taking it back from the desktop is a newer takeover, at the epoch it shows.
    expect((await w.desk('take', w.epoch())).control).toMatchObject({ lease: LEASE })
  })

  it('refuses another thread\'s tab, a thread with no browser, and an old host session; ending an unknown lease does nothing', async () => {
    const w = await setup()
    await expect(w.desk('take', 1, LEASE, 'theirs', 't')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(w.desk('take', 1, LEASE, 'archived', 'old')).rejects.toMatchObject({ code: 'forbidden', message: expect.stringMatching(/archived/) })
    await expect(w.transport.desktopControl('main', 'p1', 1, { hostSessionId: 'bh_oldsession00', lease: LEASE, op: 'take', threadId: 't', tabId: 'tab', epoch: 1, documentVersion: 1 }))
      .rejects.toMatchObject({ code: 'connection_closed' })
    await expect(w.transport.desktopControl('other-connection', 'p1', 1, { hostSessionId: w.hostSessionId, lease: LEASE, op: 'end' }))
      .rejects.toMatchObject({ code: 'connection_closed' })
    await expect(w.end('bl_neverusedlease')).resolves.toEqual({})
  })

  it('tells the agent run right away when a person closes its tab, and stays quiet for unused tabs', async () => {
    const { transport, hostSessionId } = await setup()
    const notified: Array<{ threadId: string; tabId: string; runId: string | null }> = []
    const browser = new AgentBrowser({ host: transport, onPersonClosed: (event) => notified.push(event) })
    const signal = new AbortController().signal
    await browser.observe({ threadId: 't', runId: 'r1' }, 'tab', { mayAct: true, signal })
    const waiting = browser.requestHuman({ threadId: 't', runId: 'r1' }, 'tab', 'Check the box', signal)
    await vi.waitFor(() => expect(transport.askOf('tab')?.asks).toBe('Check the box'))

    // A closed notification claiming the wrong thread is rejected and leaves the tab untouched.
    await expect(transport.desktopControl('main', 'p1', 1, { hostSessionId, lease: LEASE, op: 'closed', threadId: 'wrong', tabId: 'tab' }))
      .rejects.toMatchObject({ code: 'forbidden' })
    expect(transport.controls.get('tab')?.current.kind).toBe('asked')
    expect(notified).toEqual([])

    await transport.desktopControl('main', 'p1', 1, { hostSessionId, lease: LEASE, op: 'closed', threadId: 't', tabId: 'tab' })
    await expect(waiting).rejects.toThrow(/person closed/i)
    expect(browser.target('t')).toBeNull()
    expect(notified).toEqual([{ threadId: 't', tabId: 'tab', runId: 'r1' }])

    // Closing a tab no agent touched or targeted does not spam the run.
    await transport.desktopControl('main', 'p1', 1, { hostSessionId, lease: LEASE, op: 'closed', threadId: 'other', tabId: 'theirs' })
    expect(notified).toHaveLength(1)
  })
})

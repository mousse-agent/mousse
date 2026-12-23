/**
 * Threads of another computer that a window keeps in view: the stream they travel on, the leases that
 * hold it, the order of what arrives, the copy kept for when the computer is offline.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanupAll, linked } from './routerFixture'

afterAll(cleanupAll)

const message = (id: string, content: string) => ({
  id,
  role: 'user',
  content,
  timestamp: new Date().toISOString()
})

describe('a thread in view', () => {
  let t: Awaited<ReturnType<typeof linked>>
  beforeAll(async () => {
    t = await linked()
  }, 120_000)

  it('attaches on focus, shares one stream between windows, and lets go after the idle time', async () => {
    const thread = t.thread('Streamed')
    const id = t.qualified(thread.id)
    const here = () =>
      t.router.attached.state().find((row) => row.threadId === thread.id)
    await t.dispatch('threads.focus', { threadId: id }, t.connection('w1'))
    await t.dispatch('threads.focus', { threadId: id }, t.connection('w2'))
    expect(here()).toEqual({ node: t.node, threadId: thread.id, focused: true, attached: true })
    // Two windows, one stream: the owner holds a single one for this computer.
    expect(t.ownerThreads().privateHead(t.callerNode, thread.id)).toBeDefined()
    expect(t.router.attached.state().filter((row) => row.threadId === thread.id)).toHaveLength(1)
    await t.dispatch('threads.focus', { threadId: id, focused: false }, t.connection('w1'))
    expect(here()?.focused).toBe(true)
    // The lease of a window that closes ends with it.
    ;(t.caller.domains as { notifyConnectionClosed(id: string): void }).notifyConnectionClosed('w2')
    expect(here()).toMatchObject({ focused: false, attached: true })
    // Nobody has it in view for the idle time: the stream is let go on both sides.
    ;(t.router.attached as unknown as { options: { idleMs?: number } }).options.idleMs = 20
    await t.dispatch('threads.focus', { threadId: id }, t.connection('w3'))
    await t.dispatch('threads.focus', { threadId: id, focused: false }, t.connection('w3'))
    await vi.waitFor(() => expect(here()).toBeUndefined(), { timeout: 5000 })
    await vi.waitFor(() => expect(t.ownerThreads().privateHead(t.callerNode, thread.id)).toBeUndefined(), {
      timeout: 5000
    })
    ;(t.router.attached as unknown as { options: { idleMs?: number } }).options.idleMs = undefined
  }, 60_000)

  it('attaches the next thread at once right after a stream is let go, without finding the computer offline', async () => {
    const options = (t.router.attached as unknown as { options: { idleMs?: number } }).options
    const released = t.thread('Released')
    options.idleMs = 20
    // Focused and let go at once, so the stream is closed while the owner may still be sending what it holds.
    await t.dispatch('threads.focus', { threadId: t.qualified(released.id) }, t.connection('idle'))
    await t.dispatch('threads.focus', { threadId: t.qualified(released.id), focused: false }, t.connection('idle'))
    await vi.waitFor(() => expect(t.router.attached.state().some((row) => row.threadId === released.id)).toBe(false), {
      timeout: 5000
    })
    await vi.waitFor(() => expect(t.ownerThreads().privateHead(t.callerNode, released.id)).toBeUndefined(), {
      timeout: 5000
    })
    options.idleMs = undefined
    const opened = vi.spyOn(t.client(), 'openStream')
    const next = t.thread('Next')
    await t.dispatch('threads.focus', { threadId: t.qualified(next.id) })
    // The first attach opens the stream: no `computer_offline`, and no retry a second later.
    await expect(opened.mock.results[0]?.value).resolves.toBeDefined()
    expect(t.router.attached.state().find((row) => row.threadId === next.id)?.attached).toBe(true)
    expect(() => t.caller.net.session(t.node)).not.toThrow()
    opened.mockRestore()
  }, 60_000)

  it('turns the metadata of a thread in view into a change of its row in the merged lists', async () => {
    const thread = t.thread('Before')
    const id = t.qualified(thread.id)
    await t.dispatch('threads.focus', { threadId: id })
    // The stream is open when the focus returns, so the rename travels on it.
    expect(t.router.attached.state().find((row) => row.threadId === thread.id)?.attached).toBe(true)
    const applied = vi.spyOn(t.caller.bridge.lists, 'applyMetadata')
    const from = t.events.length
    t.owner.threads.updateThreadMeta(thread.id, { name: 'After' })
    await vi.waitFor(() => expect(applied).toHaveBeenCalledWith(t.node, expect.objectContaining({ id: thread.id, name: 'After' })), {
      timeout: 10_000
    })
    await vi.waitFor(() => expect(t.caller.bridge.lists.threads().find((row) => row.id === id)?.name).toBe('After'), { timeout: 10_000 })
    // Windows hear it as a change of the list.
    const lists = t.events.slice(from).filter((event) => event.type === 'threads.updated')
    expect(lists.length).toBeGreaterThan(0)
    applied.mockRestore()
  }, 60_000)

  it('brings the events in order with qualified ids, and the snapshot is the same transcript', async () => {
    const thread = t.thread('Events')
    const id = t.qualified(thread.id)
    await t.dispatch('threads.focus', { threadId: id })
    const opening = await t.dispatch('thread.snapshot', { threadId: id })
    expect(opening).toMatchObject({ thread: { id }, messages: [], queue: [] })
    // Opening is over once the owner's note that it watches the folder has come too: only what comes after counts.
    const watched = () => t.events.filter((event) => event.threadId === id && event.type === 'files.changed').map((event) => event.data.changed)
    await vi.waitFor(() => expect(watched()).toContainEqual(['files', 'git']), { timeout: 10_000 })
    const from = t.events.length
    for (const n of [1, 2, 3])
      t.owner.orchestrator.emit('thread-message', {
        threadId: thread.id,
        message: message(`m${n}`, `message ${n}`)
      })
    t.owner.orchestrator.emit('turn-started', { threadId: thread.id })
    await vi.waitFor(
      () => expect(t.events.slice(from).filter((event) => event.threadId === id).length).toBe(4),
      { timeout: 10_000 }
    )
    const mine = t.events.slice(from).filter((event) => event.threadId === id)
    expect(mine.map((event) => event.type)).toEqual([
      'thread.message',
      'thread.message',
      'thread.message',
      'turn.started'
    ])
    expect(mine.map((event) => event.data.message?.id)).toEqual(['m1', 'm2', 'm3', undefined])
    expect(mine[3].data).toEqual({ threadId: id })
    const beforeSnapshot = t.caller.protocolSequence()
    const after = await t.dispatch('thread.snapshot', { threadId: id })
    expect(after.messages.map((row: { id: string }) => row.id)).toEqual(['m1', 'm2', 'm3'])
    expect(after.activeTurn).toMatchObject({ active: true })
    // Events up to the revision are in the snapshot; `snapshot` itself pushes `thread.freshness` after capturing it (#2519).
    expect(after.revision).toBe(beforeSnapshot)
    expect(t.caller.protocolSequence()).toBe(after.revision + 1)
    expect(t.events.at(-1)).toMatchObject({ type: 'thread.freshness', threadId: id, data: { threadId: id, cached: false } })
    // No event named a thread of the owner by its own id.
    for (const event of t.events.slice(from)) expect(JSON.stringify(event)).not.toContain(`"${thread.id}"`)
  }, 60_000)

  it('keeps the background-work row of a thread in view up to date: each change there arrives whole, with qualified ids', async () => {
    const thread = t.thread('Background')
    const id = t.qualified(thread.id)
    await t.dispatch('threads.focus', { threadId: id })
    await t.dispatch('thread.snapshot', { threadId: id })
    const from = t.events.length
    const work = {
      threadId: thread.id,
      items: [{ id: 'mon-1', kind: 'command', description: 'Watch the build', command: 'npm run build', startedAt: new Date().toISOString(), until: new Date(Date.now() + 60_000).toISOString(), latest: 'compiled 12 files' }],
      providerWork: false,
      latest: { id: 'mon-1', line: 'compiled 12 files', at: new Date().toISOString() }
    }
    const picture = vi.spyOn(t.owner.orchestrator, 'backgroundWork').mockReturnValue(work as never)
    // A monitor started there, then printed a line: the owner's window hears `thread.backgroundWork`, and so does this one.
    t.owner.orchestrator.emit('background-work', { threadId: thread.id })
    await vi.waitFor(
      () => expect(t.events.slice(from).some((event) => event.threadId === id && event.type === 'thread.backgroundWork')).toBe(true),
      { timeout: 10_000 }
    )
    const heard = t.events.slice(from).find((event) => event.type === 'thread.backgroundWork')!
    expect(heard.data).toEqual({ ...work, threadId: id })
    // Another thread's change is not this thread's.
    t.owner.orchestrator.emit('background-work', { threadId: 'another-thread' })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(t.events.slice(from).filter((event) => event.type === 'thread.backgroundWork')).toHaveLength(1)
    picture.mockRestore()
  }, 60_000)

  it('says when what a subagent on another computer does there changed, so its row does not stay on "starting"', async () => {
    const thread = t.thread('Parent')
    const id = t.qualified(thread.id)
    await t.dispatch('threads.focus', { threadId: id })
    await t.dispatch('thread.snapshot', { threadId: id })
    // The thread just attached: its list is announced once anyway, and that is not the change below.
    await vi.waitFor(() => expect(t.events.some((event) => event.type === 'subagents.updated' && event.data.parentThreadId === id)).toBe(true), { timeout: 10_000 })
    await new Promise((resolve) => setTimeout(resolve, 200))
    const from = t.events.length
    // The stand-in's own runs do not move while its real ones do: only this says that they did.
    const lineage = vi.spyOn(t.owner.runEngine.delegations, 'getLineage').mockImplementation((child) =>
      (child === 'standin-1' ? { threadId: child, parentThreadId: thread.id, relationship: 'subagent' } : null) as never)
    t.owner.orchestrator.emit('subagent-changed', { threadId: 'standin-1' })
    await vi.waitFor(
      () => expect(t.events.slice(from)).toContainEqual(expect.objectContaining({ type: 'subagents.updated', data: { parentThreadId: id } })),
      // Sooner than the list is announced again for every thread in view, a few seconds after it attached.
      { timeout: 2_500 }
    )
    lineage.mockRestore()
  }, 60_000)

  it('gives the same transcript whether the routed read or the stream arrives last', async () => {
    const thread = t.thread('Orders')
    const id = t.qualified(thread.id)
    await t.dispatch('threads.focus', { threadId: id })
    await t.dispatch('thread.snapshot', { threadId: id })
    const real = t.client().call.bind(t.client())
    const slow = vi.spyOn(t.client(), 'call').mockImplementation(async (...args) => {
      const answer = await real(...args)
      await new Promise((resolve) => setTimeout(resolve, 400))
      return answer
    })
    const reading = t.dispatch('thread.snapshot', { threadId: id })
    // The stream's record lands while the routed read is still on its way.
    t.owner.orchestrator.emit('thread-message', { threadId: thread.id, message: message('x1', 'first') })
    const during = await reading
    // And another lands after the read has returned.
    t.owner.orchestrator.emit('thread-message', { threadId: thread.id, message: message('x2', 'second') })
    await vi.waitFor(
      async () => {
        const later = await t.dispatch('thread.snapshot', { threadId: id })
        expect(later.messages.map((row: { id: string }) => row.id)).toEqual(['x1', 'x2'])
      },
      { timeout: 10_000 }
    )
    // Whichever side was first, no message is missing and none is there twice.
    const ids = during.messages.map((row: { id: string }) => row.id)
    expect(new Set(ids).size).toBe(ids.length)
    slow.mockRestore()
  }, 60_000)
})

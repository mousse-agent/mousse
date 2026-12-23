/**
 * Threads of another computer that a window keeps in view: the live view they travel on, the leases that hold it, and
 * the order of what arrives.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { LiveViews } from '../../../../src/mms/bridge/live/LiveViews'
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

  /** The threads the owner is followed on by the caller now. */
  const followed = (): Array<string | undefined> =>
    (t.owner.bridge as unknown as { views: LiveViews }).views
      .readBy(t.callerNode)
      .flatMap((subject) => (subject.kind === 'thread' ? [subject.threadId] : []))
  const live = (threadId: string) =>
    vi.waitFor(() => expect(t.router.attached.state().find((row) => row.threadId === threadId)?.attached).toBe(true), {
      timeout: 5_000
    })

  it('follows a thread on focus, once for two windows, and lets go after the idle time', async () => {
    const thread = t.thread('Followed')
    const id = t.qualified(thread.id)
    const here = () => t.router.attached.state().find((row) => row.threadId === thread.id)
    await t.dispatch('threads.focus', { threadId: id }, t.connection('w1'))
    await t.dispatch('threads.focus', { threadId: id }, t.connection('w2'))
    await live(thread.id)
    expect(followed()).toEqual([thread.id])
    await t.dispatch('threads.focus', { threadId: id, focused: false }, t.connection('w1'))
    expect(here()?.focused).toBe(true)
    // The lease of a window that closes ends with it.
    ;(t.caller.domains as { notifyConnectionClosed(id: string): void }).notifyConnectionClosed('w2')
    expect(here()).toMatchObject({ focused: false, attached: true })
    // Nobody has it in view for the idle time: it is let go on both sides.
    const { options } = t.router.attached as unknown as { options: { idleMs?: number } }
    options.idleMs = 20
    await t.dispatch('threads.focus', { threadId: id }, t.connection('w3'))
    await t.dispatch('threads.focus', { threadId: id, focused: false }, t.connection('w3'))
    await vi.waitFor(() => expect(here()).toBeUndefined(), { timeout: 5000 })
    await vi.waitFor(() => expect(followed()).toEqual([]), { timeout: 5000 })
    options.idleMs = undefined
  }, 60_000)

  it('ends for a thread made private there, which is then gone', async () => {
    const thread = t.thread('Soon private')
    const id = t.qualified(thread.id)
    await t.dispatch('threads.focus', { threadId: id })
    await t.dispatch('thread.snapshot', { threadId: id })
    t.owner.threads.updateThreadMeta(thread.id, { localOnly: true })
    await vi.waitFor(() => expect(followed()).not.toContain(thread.id), { timeout: 5_000 })
    expect(await t.refused(t.dispatch('thread.snapshot', { threadId: id }))).toMatchObject({ code: 'thread_not_found' })
  }, 60_000)

  it('shows a rename there in the row of the merged lists', async () => {
    const thread = t.thread('Before')
    const id = t.qualified(thread.id)
    const named = (name: string) =>
      vi.waitFor(() => expect(t.caller.bridge.lists.threads().find((row) => row.id === id)?.name).toBe(name), { timeout: 10_000 })
    await named('Before')
    const from = t.events.length
    t.owner.threads.updateThreadMeta(thread.id, { name: 'After' })
    await named('After')
    // Windows hear that row, not the whole list.
    expect(t.events.slice(from).filter((event) => event.type === 'threads.row' && event.data.thread?.id === id)).not.toHaveLength(0)
    expect(t.events.slice(from).filter((event) => event.type === 'threads.updated')).toHaveLength(0)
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
    // Its row in the lists changes too, on the lists' own view.
    const heard = () => t.events.slice(from).filter((event) => event.threadId === id && event.type !== 'threads.row')
    await vi.waitFor(() => expect(heard().length).toBe(4), { timeout: 10_000 })
    const mine = heard()
    expect(mine.map((event) => event.type)).toEqual([
      'thread.message',
      'thread.message',
      'thread.message',
      'turn.started'
    ])
    expect(mine.map((event) => event.data.message?.id)).toEqual(['m1', 'm2', 'm3', undefined])
    expect(mine[3].data).toEqual({ threadId: id })
    const after = await t.dispatch('thread.snapshot', { threadId: id })
    expect(after.messages.map((row: { id: string }) => row.id)).toEqual(['m1', 'm2', 'm3'])
    expect(after.activeTurn).toMatchObject({ active: true })
    // Events up to the revision are in the snapshot, every one of the thread's own; the snapshot itself says it is current.
    const later = t.events.slice(after.revision).filter((event) => event.threadId === id && event.type !== 'threads.row')
    expect(later).toMatchObject([{ type: 'thread.freshness', data: { threadId: id, cached: false } }])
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

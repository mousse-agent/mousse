/**
 * A thread of another computer in this one's windows (`docs/plans/live-views.md`): what they are given while it is
 * live, after something was missed, from the copy kept of it, and when it cannot be read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachedThreads, FRESHNESS_EVENT } from '../../../../src/mms/bridge/routed/attachedThreads'
import { computerOffline, translateNetError } from '../../../../src/mms/bridge/routed/computerErrors'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import { scriptedViews } from '../live/scriptedViews'

type Loose = Record<string, any>
const NODE = newId('node') as NodeId
const ID = `${NODE}:t1`
const T0 = Date.parse('2026-12-01T10:00:00.000Z')
const message = (id: string, minute = 0, more: Loose = {}) => ({
  id,
  role: 'user',
  content: id,
  timestamp: new Date(T0 + minute * 60_000).toISOString(),
  ...more
})
const thread = (messages: Loose[], more: Loose = {}) => ({
  thread: { id: 't1', name: 'T' },
  messages,
  queue: [],
  pendingQuestions: [],
  activeTurn: { active: false, running: false },
  ...more
})
const ids = (rows: Loose[]) => rows.map((row) => row.id)

function setup(options: { row?: Loose; idleMs?: number; maxPerComputer?: number } = {}) {
  const world = { online: true, row: 'row' in options ? options.row : { id: ID } }
  const events: Loose[] = []
  const views = scriptedViews(() => world.online)
  const kept = new Map<string, { savedAt: number; data: string }>()
  const extras: Loose = {}
  const sending = new Set<string>()
  const call = vi.fn(async (_node: NodeId, _method: string, _params: Loose): Promise<Loose> => {
    if (!world.online) throw computerOffline({ node: NODE, name: 'Studio' })
    return { agents: [], tasks: [], ...extras }
  })
  const make = () =>
    new AttachedThreads({
      services: { events: { emit: (event: Loose) => events.push(event.data) }, protocolSequence: () => events.length } as never,
      client: { follow: views.follow, call, sending: (_node: NodeId, id: string) => sending.has(id) } as never,
      copies: {
        copy: (_node, of) => kept.get((of as { thread: string }).thread),
        saveCopy: (_node, of, data) => void kept.set((of as { thread: string }).thread, { savedAt: Date.now(), data }),
        dropCopy: (_node, of) => void kept.delete((of as { thread: string }).thread)
      },
      self: () => 'nod_self',
      computer: (node) => ({ node, name: 'Studio' }),
      listed: () => world.row,
      ...(options.idleMs ? { idleMs: options.idleMs } : {}),
      ...(options.maxPerComputer ? { maxPerComputer: options.maxPerComputer } : {})
    })
  const state = { attached: make() }
  const turn = () => vi.advanceTimersByTimeAsync(0)
  return {
    world,
    events,
    kept,
    extras,
    sending,
    call,
    views,
    turn,
    get attached() {
      return state.attached
    },
    read: () => state.attached.snapshot(NODE, 't1') as Promise<Loose>,
    /** A window opens the thread and is given it live. */
    async open(messages: Loose[] = [message('m1')], more: Loose = {}, id = 't1'): Promise<Loose> {
      state.attached.focus('window', NODE, id)
      const reading = state.attached.snapshot(NODE, id) as Promise<Loose>
      await turn()
      views.opened.at(-1)!.full(thread(messages, more))
      return reading
    },
    /** Opens each of these in turn, as a person who clicks through them: only the last is left in view. */
    async visit(...threads: string[]): Promise<void> {
      for (const id of threads) {
        await this.open([message(`in-${id}`)], {}, id)
        await vi.advanceTimersByTimeAsync(1_000)
        if (id !== threads.at(-1)) state.attached.unfocus('window', NODE, id)
      }
    },
    followed: () => state.attached.state().map((row) => row.threadId),
    last: () => views.opened.at(-1)!,
    /** The events since the last call, without the freshness ones. */
    heard: (): Array<[string, Loose]> =>
      events.splice(0).flatMap((event) => (event.type === FRESHNESS_EVENT ? [] : [[event.type, event.data]])),
    freshness: () => events.filter((event) => event.type === FRESHNESS_EVENT).at(-1)?.data,
    async offline(): Promise<void> {
      world.online = false
      views.statusChanged(NODE)
      await turn()
    },
    async back(): Promise<void> {
      world.online = true
      views.statusChanged(NODE)
      await turn()
    },
    /** Mousse here quits and starts again: only what is on disk is left. */
    restart(): void {
      state.attached.close()
      state.attached = make()
    }
  }
}

beforeEach(() => void vi.useFakeTimers({ now: T0 }))
afterEach(() => void vi.useRealTimers())

describe('a thread of another computer in view', () => {
  it('is opened once for every window, and gives each change as its own computer would', async () => {
    const t = setup()
    const first = await t.open()
    expect(ids(first.messages)).toEqual(['m1'])
    expect(first.thread.id).toBe(ID)
    t.attached.focus('another', NODE, 't1')
    await t.read()
    expect(t.views.opened).toHaveLength(1)
    t.heard()
    const reply = { role: 'assistant', content: 'a', streaming: true }
    t.last().changes(['thread.message', { threadId: 't1', message: message('m2', 1, reply) }], ['turn.started', { threadId: 't1' }])
    t.last().changes(['thread.message-updated', { threadId: 't1', message: message('m2', 1, { ...reply, content: 'ab' }) }])
    // Added and updated before it was sent: it comes as an update of a message no window has.
    t.last().changes(['thread.message-updated', { threadId: 't1', message: message('m3', 2) }])
    expect(t.heard().map(([type, data]) => [type, data.message?.id ?? data.threadId])).toEqual([
      ['thread.message', 'm2'],
      ['turn.started', ID],
      ['thread.message-updated', 'm2'],
      ['thread.message', 'm3']
    ])
    const later = await t.read()
    expect(ids(later.messages)).toEqual(['m1', 'm2', 'm3'])
    expect(later.activity).toBe('processing')
  })

  it('leaves an update of the older part, which is not here, out of the transcript', async () => {
    const t = setup()
    await t.open([message('m5', 5)], { earlier: { before: 'm5', count: 4 } })
    t.last().changes(['thread.message-updated', { threadId: 't1', message: message('m2', 2) }])
    expect(ids((await t.read()).messages)).toEqual(['m5'])
  })

  it('gives the whole transcript again after changes were missed, with the prompts and turn that differ', async () => {
    const t = setup()
    await t.open([message('m1')], { pendingQuestions: [{ requestId: 'q1' }], activeTurn: { active: true, running: true } })
    t.last().end('peer_offline')
    expect(t.freshness()).toMatchObject({ cached: true, refreshing: true, since: T0 })
    t.heard()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(t.last().after).toEqual({ run: 'run-0', seq: 1 })
    t.last().changes(
      ['questions.updated', { threadId: 't1', pending: [{ requestId: 'q2' }] }],
      ['turn.completed', { threadId: 't1' }],
      ['turn.steered', { threadId: 't1', text: 'long ago' }],
      ['thread.message', { threadId: 't1', message: message('m2', 1) }]
    )
    expect(t.freshness()).toEqual({ threadId: ID, cached: false })
    const heard = t.heard()
    expect(heard.map(([type]) => type)).toEqual([
      'thread.messages',
      'queue.updated',
      'questions.cleared',
      'questions.pending',
      'turn.completed',
      'subagents.updated',
      'secrets.requests.changed',
      'files.changed'
    ])
    expect(heard[0]![1]).toMatchObject({ replace: true })
    expect(ids(heard[0]![1].messages)).toEqual(['m1', 'm2'])
  })

  it('reads the agents, the tasks and its folder again after notices may have been missed', async () => {
    const t = setup()
    await t.open()
    // Its folder is not read again by the window that opens it: that has just read it.
    expect(t.heard().map(([type]) => type)).not.toContain('files.changed')
    t.last().end('peer_offline')
    t.heard()
    t.extras.agents = [{ id: 'agent-meanwhile' }]
    await vi.advanceTimersByTimeAsync(1_000)
    t.last().changes()
    await t.turn()
    expect(t.heard()).toEqual([
      ['files.changed', { threadId: ID, changed: ['folder', 'files', 'git', 'search'] }],
      ['agents.updated', { threadId: ID, agents: [{ id: 'agent-meanwhile' }] }],
      ['tasks.updated', { threadId: ID, tasks: [] }]
    ])
  })

  it('reads its folder again when the thread could not be read at first, so neither could the folder', async () => {
    for (const fail of [
      (t: ReturnType<typeof setup>) => t.views.refusals.push(new NetError('internal')),
      (t: ReturnType<typeof setup>) => (t.world.online = false)
    ]) {
      const t = setup()
      fail(t)
      t.attached.focus('window', NODE, 't1')
      await t.back()
      await vi.advanceTimersByTimeAsync(1_000)
      t.last().full(thread([message('m1')]))
      expect(t.heard().filter(([type]) => type === 'files.changed')).toEqual([
        ['files.changed', { threadId: ID, changed: ['folder', 'files', 'git', 'search'] }]
      ])
    }
  })

  it('never answers with agents older than ones a notice brought while its computer answered', async () => {
    const t = setup()
    await t.open()
    const { promise, resolve } = Promise.withResolvers<Loose>()
    t.call.mockImplementationOnce(() => promise)
    const reading = t.read()
    t.last().notice('agents.updated', { agents: [{ id: 'agent-new' }] })
    resolve({ agents: [{ id: 'agent-old' }], tasks: [{ id: 'task-old' }] })
    const read = await reading
    expect(ids(read.agents)).toEqual(['agent-new'])
    expect(ids(read.tasks)).toEqual(['task-old'])
    t.extras.agents = [{ id: 'agent-later' }]
    expect(ids((await t.read()).agents)).toEqual(['agent-later'])
  })

  it('pushes only settled messages of a thread nobody has in view, and lets it go after the idle time', async () => {
    const t = setup({ idleMs: 5_000 })
    await t.open()
    t.attached.unfocus('window', NODE, 't1')
    t.heard()
    t.last().changes(['thread.message', { threadId: 't1', message: message('m2', 1, { streaming: true }) }])
    t.last().notice('agents.updated', { agents: [] })
    t.last().changes(['thread.message-updated', { threadId: 't1', message: message('m2', 1) }])
    expect(t.heard().map(([type]) => type)).toEqual(['thread.message-updated'])
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.last().closed).toBe(true)
    expect(t.attached.state()).toEqual([])
  })

  it('makes room by letting go of the thread used longest ago, never of one in view', async () => {
    const t = setup({ maxPerComputer: 2 })
    await t.visit('t1', 't2')
    t.attached.focus('window', NODE, 't3')
    expect(t.followed()).toEqual(['t2', 't3'])
    // All of them are in view: one more is followed too, and none of them stops being live without a word.
    t.attached.focus('window', NODE, 't4')
    expect(t.followed()).toEqual(['t2', 't3', 't4'])
  })
})

describe('a connection with no place left for something that stays open', () => {
  it('is given the place of the thread used longest ago that nobody has in view', async () => {
    const t = setup()
    await t.visit('t1', 't2', 't3')
    t.attached.givePlace(NODE)
    expect(t.followed()).toEqual(['t2', 't3'])
    expect(t.views.opened[0]!.closed).toBe(true)
    t.attached.givePlace(NODE)
    // The one in view stays, however often a place is asked for.
    t.attached.givePlace(NODE)
    expect(t.followed()).toEqual(['t3'])
  })

  it('is not given the place of a thread a message is on its way to, or of one a window waits for', async () => {
    const t = setup()
    await t.visit('t1', 't2', 't3')
    t.sending.add('t1')
    t.attached.givePlace(NODE)
    expect(t.followed()).toEqual(['t1', 't3'])
    const waited = t.attached.snapshot(NODE, 't4').catch(() => undefined)
    t.attached.givePlace(NODE)
    expect(t.followed()).toEqual(['t1', 't3', 't4'])
    t.sending.clear()
    t.attached.givePlace(NODE)
    expect(t.followed()).toEqual(['t3', 't4'])
    t.attached.close()
    await waited
  })

  it('shows the thread that gave way from its copy when it is opened again, then all that came meanwhile', async () => {
    const t = setup()
    await t.visit('t1', 't2')
    t.attached.givePlace(NODE)
    expect(t.followed()).toEqual(['t2'])
    t.heard()
    t.attached.focus('window', NODE, 't1')
    const shown = await t.read()
    expect(shown).toMatchObject({ savedCopy: true })
    expect(ids(shown.messages)).toEqual(['in-t1'])
    await t.turn()
    t.last().full(thread([message('in-t1'), message('meanwhile-1', 1), message('meanwhile-2', 2)]))
    expect(t.freshness()).toEqual({ threadId: ID, cached: false })
    const all = t.heard().find(([type]) => type === 'thread.messages')![1]
    expect(ids(all.messages)).toEqual(['in-t1', 'meanwhile-1', 'meanwhile-2'])
  })
})

describe('a thread of another computer that was read here before', () => {
  it('is shown at once from its copy, marked as one, until the live thread replaces it', async () => {
    const t = setup()
    await t.open([message('old')], { activeTurn: { active: true, running: true } })
    t.restart()
    t.call.mockClear()
    t.attached.focus('window', NODE, 't1')
    const read = await t.read()
    expect(read).toMatchObject({ savedCopy: true, activity: 'idle' })
    expect(read.offline).toBeUndefined()
    expect(ids(read.messages)).toEqual(['old'])
    // Nothing waited for its computer.
    expect(t.call).not.toHaveBeenCalled()
    expect(t.freshness()).toEqual({ threadId: ID, cached: true, refreshing: true, since: T0 })
    t.heard()
    t.extras.tasks = [{ id: 'task' }]
    await t.turn()
    t.last().full(thread([message('old'), message('new', 1)]))
    expect(t.freshness()).toEqual({ threadId: ID, cached: false })
    await t.turn()
    const heard = t.heard()
    expect(ids(heard.find(([type]) => type === 'thread.messages')![1].messages)).toEqual(['old', 'new'])
    // The copy said nothing of them.
    expect(ids(heard.find(([type]) => type === 'tasks.updated')![1].tasks)).toEqual(['task'])
  })

  it('is shown while its computer is offline, and is live again when it is back', async () => {
    const t = setup()
    await t.open([message('old')])
    t.restart()
    await t.offline()
    t.attached.focus('window', NODE, 't1')
    expect(await t.read()).toMatchObject({ offline: { node: NODE, name: 'Studio' }, messages: [{ id: 'old' }] })
    expect(t.freshness()).toMatchObject({ cached: true, refreshing: false })
    await t.back()
    t.last().full(thread([message('new')]))
    const read = await t.read()
    expect(read.offline).toBeUndefined()
    expect(ids(read.messages)).toEqual(['new'])
  })

  it.each([
    ['expires', { expiresAt: '2026-12-20T00:00:00.000Z' }],
    ['is archived', { archivedAt: '2026-12-01T00:00:00.000Z' }],
    ['is no longer shared', { notShared: true }]
  ])('is not shown from a copy once it %s, and the copy goes', async (_name, row) => {
    const t = setup()
    await t.open([message('old')])
    t.restart()
    expect(t.kept.size).toBe(1)
    t.world.row = { id: ID, ...row }
    await t.offline()
    await expect(t.read()).rejects.toMatchObject({ code: 'computer_offline' })
    expect(t.kept.size).toBe(0)
  })

  it.each([
    ['is private', {}, { localOnly: true }],
    ['is incognito', {}, { incognito: true }],
    ['is not listed', undefined, {}]
  ])('keeps no copy of one that %s', async (_name, row, more) => {
    const t = setup({ row: row && { id: ID, ...row } })
    await t.open([message('old')], { thread: { id: 't1', name: 'T', ...more } })
    t.restart()
    expect(t.kept.size).toBe(0)
  })

  it('keeps the newest messages of one too long to keep whole, and says how many are left out', async () => {
    const t = setup()
    const long = Array.from({ length: 40 }, (_, at) => message(`m${at}`, at, { content: 'x'.repeat(100_000) }))
    await t.open(long, { earlier: { before: 'm0', count: 7 } })
    t.restart()
    const { messages, earlier } = JSON.parse(t.kept.get('t1')!.data)
    expect(messages.at(-1).id).toBe('m39')
    expect(messages.length).toBeLessThan(40)
    expect(earlier.count).toBe(7 + 40 - messages.length)
    expect(t.kept.get('t1')!.data.length).toBeLessThan(2 * 1024 * 1024)
  })

  it('writes the copy of one that stays open once an hour, and only when it changed', async () => {
    const t = setup()
    await t.open()
    const text = (at: number) => t.last().changes(['thread.message', { threadId: 't1', message: message(`n${at}`, at) }])
    for (let at = 0; at < 50; at++) text(at)
    expect(t.kept.size).toBe(0)
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(JSON.parse(t.kept.get('t1')!.data).messages).toHaveLength(51)
    t.kept.clear()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(t.kept.size).toBe(0)
  })
})

describe('a thread of another computer that cannot be read', () => {
  it('says why at once when its view fails to open, and is read by the next try', async () => {
    const t = setup()
    t.views.refusals.push(new NetError('internal'))
    await expect(t.read()).rejects.toMatchObject({ code: 'internal' })
    const reading = t.read()
    await t.turn()
    t.last().full(thread([message('m1')]))
    expect(ids((await reading).messages)).toEqual(['m1'])
  })

  it('waits for a free place on a busy connection instead of saying busy at once', async () => {
    const t = setup()
    t.views.refusals.push(new NetError('rate_limited'), new NetError('rate_limited'))
    const reading = t.read()
    await vi.advanceTimersByTimeAsync(3_000)
    t.last().full(thread([message('m1')]))
    expect(ids((await reading).messages)).toEqual(['m1'])
  })

  it('is shown while its computer is too busy for the read beside it, when its view has it here', async () => {
    const t = setup()
    await t.open([message('m1')])
    t.call.mockRejectedValue(translateNetError(new NetError('rate_limited'), { node: NODE, name: 'Studio' }))
    const read = await t.read()
    expect(ids(read.messages)).toEqual(['m1'])
    expect(read.offline).toBeUndefined()
  })

  it('says busy at once when its computer is too busy and the thread is not here yet', async () => {
    const t = setup()
    t.call.mockRejectedValue(translateNetError(new NetError('rate_limited'), { node: NODE, name: 'Studio' }))
    await expect(t.read()).rejects.toMatchObject({ code: 'rate_limited' })
  })

  it('a read made while it is being opened again hears how that goes, not why the time before failed', async () => {
    const t = setup()
    t.views.refusals.push(new NetError('internal'))
    await expect(t.read()).rejects.toMatchObject({ code: 'internal' })
    await vi.advanceTimersByTimeAsync(1_000)
    const reading = t.read()
    await t.turn()
    t.last().full(thread([message('m1')]))
    expect(ids((await reading).messages)).toEqual(['m1'])
    expect(t.views.opened).toHaveLength(1)
  })

  it('is gone once its computer says so, with the copy kept of it', async () => {
    const t = setup()
    await t.open()
    t.restart()
    t.attached.focus('window', NODE, 't1')
    await t.read()
    await t.turn()
    t.last().end('stream_unknown')
    expect(t.kept.size).toBe(0)
    expect(t.freshness()).toMatchObject({ cached: true, refreshing: false })
    t.views.refusals.push(new NetError('stream_unknown'))
    await t.turn()
    await expect(t.read()).rejects.toMatchObject({ code: 'thread_not_found', details: { threadId: ID } })
  })

  it('goes on when its computer lets this one in again before the old refusal has arrived, and asks once, not for ever', async () => {
    const t = setup()
    await t.open()
    // Off and on again there: "on" is heard first, the old view's refusal after it.
    t.views.statusChanged(NODE)
    t.last().end('forbidden')
    await t.turn()
    expect(t.views.opened).toHaveLength(2)
    expect(t.freshness()).toMatchObject({ cached: true, refreshing: true })
    t.last().full(thread([message('m1'), message('m2', 1)]))
    expect(ids((await t.read()).messages)).toEqual(['m1', 'm2'])
    expect(t.freshness()).toMatchObject({ cached: false })

    // Off, and it stays off: nothing asks again until the computer says so, not even one it said while being asked.
    t.views.statusChanged(NODE)
    t.last().end('forbidden')
    await t.turn()
    t.last().end('forbidden')
    await vi.advanceTimersByTimeAsync(600_000)
    expect(t.views.opened).toHaveLength(3)
    expect(t.freshness()).toMatchObject({ cached: true, refreshing: false })
    t.views.statusChanged(NODE)
    await t.turn()
    expect(t.views.opened).toHaveLength(4)
  })

  it('is given up after fifteen seconds without a word', async () => {
    const t = setup()
    const reading = expect(t.read()).rejects.toMatchObject({ code: 'attach_timeout' })
    await vi.advanceTimersByTimeAsync(15_000)
    await reading
  })
})

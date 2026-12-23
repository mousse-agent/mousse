/**
 * A terminal on another computer as a window here is given it (`docs/plans/live-views.md`): its output once and in
 * order whatever the connection does, its end told once, and how input is numbered. The terminal's own computer is the
 * real owner side of its live view over a link the test drops; only the shell itself, and the calls, are replaced.
 */
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LiveViewLimits } from '../../../../src/mms/bridge/live/LiveView'
import { TERMINAL_LIMITS, TerminalSource } from '../../../../src/mms/bridge/live/terminal'
import { AttachedTerminals } from '../../../../src/mms/bridge/routed/attachedTerminals'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import {
  ROUTED_PTY_INPUT_MAX_CHARS,
  ROUTED_PTY_PASTE_MAX_BYTES
} from '../../../../src/shared/bridge/routed'
import { isUsed } from '../../../../src/mms/terminals/PtyManager'
import { NetError, type NodeId } from '../../../../src/shared/net'
import { qualifyId } from '../../../../src/shared/threadRef'
import { PROJECT_SHELL_AGENT_ID } from '../../../../src/shared/types'
import { otherComputer } from '../live/otherComputer'

const threadId = 'thread-1'
const ptyId = 'pty-1'

interface Pushed {
  type: string
  data: Record<string, unknown>
  threadId?: string
}

/** The shell on the other computer, with what its `PtyManager` says of it. */
class Shell extends EventEmitter {
  alive = true
  sequence = 0
  /** The chunks it still holds; older ones went (`forget`). */
  chunks: Array<{ sequence: number; data: string }> = []
  get scrollback(): string {
    return this.chunks.map((chunk) => chunk.data).join('')
  }
  lookup = () => (this.alive ? { alive: true, ptyId, threadId, agentId: 'a', sequence: this.sequence } : { alive: false, ptyId })
  /** Its thread's terminals, an ended one while its last output is kept. */
  terminalsOf = (owner: string) => (owner === threadId ? [{ ptyId }] : [])
  terminalOutput = () => ({ scrollback: this.scrollback, sequence: this.sequence })
  getScrollback = () => this.scrollback
  keptChunkLengths = () => this.chunks.map((chunk) => chunk.data.length)
  /** The screen in use, `reader` for this computer's. */
  used?: string
  size = { cols: 80, rows: 24 }
  usedOn = (_ptyId: string, screen: string) => ({ here: isUsed(this.used, screen), size: this.size })
  use(used?: string, cols = this.size.cols): void {
    this.used = used
    this.size = { cols, rows: 24 }
    this.emit('used', { ptyId, used, size: this.size })
  }
  print(...chunks: string[]): void {
    for (const data of chunks) {
      this.sequence += 1
      this.chunks.push({ sequence: this.sequence, data })
      this.emit('data', { ptyId, data, sequence: this.sequence })
    }
  }
  /** The oldest `count` chunks are held no longer. */
  forget(count: number): void {
    this.chunks.splice(0, count)
  }
  exit(exitCode: number): void {
    this.alive = false
    this.emit('exit', { ptyId, exitCode, signal: null })
  }
}

const open: Array<() => void> = []
afterEach(() => {
  for (const close of open.splice(0)) close()
})

function harness(
  call: (method: string, params: Record<string, unknown>) => Promise<unknown> = async () => ({}),
  options: { limits?: Partial<LiveViewLimits> } = {}
) {
  const events: Pushed[] = []
  /** The events, with those that say where the terminal is used. */
  const all: Pushed[] = []
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const shell = new Shell()
  /** Why the terminal may not be read there now. */
  const refuse: { with?: NetError } = {}
  const there = otherComputer({
    source: () => ({
      source: new TerminalSource({ ptyManager: shell as never }, threadId, ptyId),
      limits: { ...TERMINAL_LIMITS, ...options.limits }
    }),
    may: () => {
      if (refuse.with) throw refuse.with
    }
  })
  const { node } = there
  const terminals = new AttachedTerminals({
    services: { events: { emit: ({ data }: { data: Pushed }) => { all.push(data); if (data.type !== 'pty.used') events.push(data) } } } as never,
    client: {
      call: async (_node: unknown, method: string, params: Record<string, unknown>) => {
        calls.push({ method, params })
        return call(method, params)
      },
      follow: there.routed.follow.bind(there.routed)
    } as never,
  })
  open.push(() => {
    terminals.close()
    there.close()
  })
  const output = () =>
    events
      .filter((event) => event.type === 'pty.data')
      .map((event) => event.data.data as string)
      .join('')
  const live = () => vi.waitFor(() => expect(terminals.state()).toMatchObject([{ attached: true }]), { timeout: 5000 })
  return {
    node,
    there,
    terminals,
    events,
    all,
    types: () => events.map((event) => event.type),
    calls,
    shell,
    refuse,
    output,
    live,
    printed: (text: string) => vi.waitFor(() => expect(output()).toBe(text), { timeout: 5000 }),
    /** The window mounts the terminal and fits it. */
    resize: () => terminals.input(node, threadId, ptyId, 'pty.resize', { threadId, ptyId, cols: 80, rows: 24 }),
    /** The computer is there and a window reads the terminal. */
    attached: async () => {
      await there.connect()
      terminals.ensure(node, threadId, ptyId)
      await live()
    }
  }
}
/** Long enough for anything on its way to have arrived. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 60))

describe('output', () => {
  it('hands a window what the terminal printed before it was read, before anything newer, with where each chunk of it ends', async () => {
    const h = harness()
    h.shell.print('prompt', '> ')
    await h.attached()
    h.shell.print('later')
    await h.printed('prompt> later')
    // A window leaves out what it has by these.
    expect(h.events.map(({ data }) => [data.data, data.sequence, data.pieces])).toEqual([['prompt> ', 2, [6, 2]], ['later', 3, undefined]])
    expect(h.events.every((event) => !('replay' in event.data))).toBe(true)
    expect(h.events[0]).toMatchObject({ threadId: qualifyId(h.node, threadId), data: { ptyId, agentId: PROJECT_SHELL_AGENT_ID } })
  })

  it('hands windows the recent output to show instead when the terminal no longer holds all it printed', async () => {
    const h = harness()
    h.shell.print('lost', 'tail')
    h.shell.forget(1)
    await h.attached()
    await h.printed('tail')
    expect(h.events[0]!.data).toMatchObject({ sequence: 2, replay: true })
    h.shell.print('!')
    await h.printed('tail!')
    expect(h.events[1]!.data).not.toHaveProperty('replay')
  })

  it('fills in what was printed while the connection was lost, each piece once', async () => {
    const h = harness()
    await h.attached()
    h.shell.print('a', 'b')
    await h.printed('ab')
    h.there.drop()
    h.shell.print('c', 'd')
    await h.there.connect()
    h.shell.print('e')
    await h.printed('abcde')
    // It was read on from where it was: nothing was cleared, nothing came twice, and no end was told.
    await settled()
    expect(h.output()).toBe('abcde')
    expect(h.types()).not.toContain('pty.exit')
  })

  it('says in its place in the output whether the terminal is used on this computer and its size, and answers nothing that was asked while it was away', async () => {
    const h = harness(undefined, { limits: { maxChanges: 5 } })
    const said = () => h.all.splice(0).map(({ type, data }) => type === 'pty.used' ? [data.here, (data.size as { cols: number }).cols] : data.data)
    const missed = async (used: string | undefined, ...chunks: string[]) => {
      h.there.drop()
      h.shell.use(used, 80)
      h.shell.print(...chunks)
      h.shell.use(used, 70)
      await h.there.connect()
      await vi.waitFor(() => expect(h.all.at(-1)!.data).toHaveProperty('here'))
      await h.live()
      return said()
    }
    h.shell.use('reader')
    await h.attached()
    expect(h.all[0]).toMatchObject({ type: 'pty.used', data: { ptyId, threadId: qualifyId(h.node, threadId) } })
    expect(said()).toEqual([[true, 80]])
    // Also before the terminal printed anything.
    expect(await missed('reader', '0')).toEqual([[false, 80], [false, 80], '0', [false, 70], [true, 70]])
    h.shell.print('one')
    h.shell.use('phone', 45)
    h.shell.print('two', 'three')
    h.shell.use('reader', 70)
    await vi.waitFor(() => expect(h.all).toHaveLength(4))
    expect(said()).toEqual(['one', [false, 45], 'twothree', [true, 70]])
    // Away for a short time it gets the changes, for a long one the whole terminal.
    for (const used of ['reader', 'phone', undefined]) {
      const here = used && used === 'reader'
      expect(await missed(used, '1', '2')).toEqual([[false, 70], [false, 80], '12', [false, 70], [here, 70]])
      expect(await missed(used, '1', '2', '3', '4', '5', '6')).toEqual([[false, 70], '123456', [here, 70]])
    }
    // Found while the phone uses it.
    const found = harness()
    found.shell.use('phone')
    found.shell.print('old')
    await found.attached()
    expect(found.all.map(({ data }) => data.here ?? data.data)).toEqual([false, 'old', false])
  })

  it('fills in what it missed from the whole terminal when that is more than was kept of the changes', async () => {
    const h = harness(undefined, { limits: { maxChanges: 4 } })
    await h.attached()
    h.shell.print('a')
    await h.printed('a')
    h.there.away()
    h.shell.print('b', 'c', 'd', 'e', 'f', 'g')
    await h.there.connect()
    await h.printed('abcdefg')
    // The oldest output is held there no longer. What was missed is, so nothing a window shows is cleared.
    h.there.away()
    h.shell.print('1', '2', '3', '4', '5', '6')
    h.shell.forget(7)
    await h.there.connect()
    await h.printed('abcdefg123456')
    expect(h.events.at(-1)!.data).toMatchObject({ data: '123456', sequence: 13, pieces: [1, 1, 1, 1, 1, 1] })
    expect(h.events.every((event) => !('replay' in event.data))).toBe(true)
    // Away again, for more than the terminal itself holds: windows show what it holds instead.
    h.there.away()
    h.shell.print('h', 'i', 'j', 'k', 'l', 'm')
    h.shell.forget(8)
    await h.there.connect()
    await h.printed('abcdefg123456jklm')
    expect(h.events.at(-1)!.data).toMatchObject({ data: 'jklm', sequence: 19, replay: true })
    h.shell.print('!')
    await h.printed('abcdefg123456jklm!')
  })

  it.each([
    ['from what was kept of the changes', undefined],
    ['from the whole terminal', { maxChanges: 4 }]
  ])('hands over thousands of missed chunks as one event, %s: one each would get the window disconnected', async (_from, limits) => {
    const h = harness(undefined, { limits })
    await h.attached()
    h.shell.print('a')
    await h.printed('a')
    h.there.away()
    const missed = Array.from({ length: 1900 }, (_, index) => `row ${index}\n`)
    h.shell.print(...missed)
    await h.there.connect()
    await h.printed(`a${missed.join('')}`)
    expect(h.events).toHaveLength(2)
    expect(h.events[1]!.data).toMatchObject({ sequence: 1901, pieces: missed.map((row) => row.length) })
  })

  it('writes nothing again when the whole terminal comes and the window has all of it', async () => {
    const h = harness()
    await h.attached()
    h.shell.print('a', 'b')
    await h.printed('ab')
    // What the other computer kept of the changes is gone, the terminal is not.
    h.there.restart()
    await h.there.connect()
    await h.live()
    h.shell.print('c')
    await h.printed('abc')
  })
})

describe('the end', () => {
  it('tells the window once, after everything the terminal printed, and follows it no longer', async () => {
    const h = harness()
    await h.attached()
    h.shell.print('bye')
    h.shell.exit(2)
    await vi.waitFor(() => expect(h.types()).toEqual(['pty.data', 'pty.exit']))
    const qualified = qualifyId(h.node, threadId)
    expect(h.events[1]).toMatchObject({
      threadId: qualified,
      data: { ptyId, agentId: PROJECT_SHELL_AGENT_ID, exitCode: 2, signal: null, threadId: qualified }
    })
    expect(h.terminals.state()).toEqual([])
    await vi.waitFor(() => expect(h.there.reading()).toEqual([]))
    await settled()
    expect(h.types()).toEqual(['pty.data', 'pty.exit'])
  })

  it('tells the end of a terminal that ended while this computer was away, after what it printed', async () => {
    const h = harness()
    await h.attached()
    h.there.away()
    h.shell.print('bye')
    h.shell.exit(0)
    await settled()
    // Out of reach is not over.
    expect(h.events).toEqual([])
    await h.there.connect()
    await vi.waitFor(() => expect(h.types()).toEqual(['pty.data', 'pty.exit']), { timeout: 5000 })
    expect(h.output()).toBe('bye')
    expect(h.events[1].data).toMatchObject({ exitCode: 0 })
  })

  it('shows the last output of a terminal that ended while this computer was away for long, then its end', async () => {
    const h = harness()
    await h.attached()
    h.shell.print('a')
    await h.printed('a')
    // Nobody read the terminal there any more, so its view was let go: this computer gets all that is kept of it.
    h.there.restart()
    h.shell.print('bye')
    h.shell.exit(0)
    await h.there.connect()
    await vi.waitFor(() => expect(h.types()).toEqual(['pty.data', 'pty.data', 'pty.exit']), { timeout: 5000 })
    expect(h.output()).toBe('aabye')
    expect(h.events[1]!.data).toMatchObject({ data: 'abye', replay: true })
    // Only through its own thread: whoever may read another one is told no more than that it is over.
    expect(new TerminalSource({ ptyManager: h.shell as never }, 'thread-2', ptyId).full('reader' as NodeId)).toEqual({ ptyId, alive: false, sequence: 0, scrollback: '' })
  })

  it('reports a terminal that was already over when it is first read', async () => {
    const h = harness()
    h.shell.exit(0)
    await h.there.connect()
    h.terminals.ensure(h.node, threadId, ptyId)
    await vi.waitFor(() => expect(h.types()).toEqual(['pty.exit']), { timeout: 5000 })
    expect(h.terminals.state()).toEqual([])
  })

  it('ends when its computer takes the access away, and nothing it prints after reaches this one', async () => {
    const h = harness()
    await h.attached()
    h.shell.print('mine')
    await h.printed('mine')
    h.refuse.with = new NetError('forbidden')
    h.there.recheck()
    h.shell.print('secret')
    await vi.waitFor(() => expect(h.types()).toEqual(['pty.data', 'pty.exit']))
    expect(h.events[1].data).toMatchObject({ ptyId, exitCode: null, signal: 'terminated' })
    expect(h.terminals.state()).toEqual([])
    await settled()
    expect(h.output()).toBe('mine')
  })

  it.each<[string, (h: ReturnType<typeof harness>) => void]>([
    ['is offline', (h) => h.there.away()],
    ['is reconnecting', (h) => h.there.drop()],
    ['needs an update', (h) => {
      h.there.drop()
      h.there.setStatus('update', { side: 'there' } as never)
    }],
    ['cannot say', (h) => {
      h.refuse.with = new NetError('incompatible_peer')
      h.there.recheck()
    }]
  ])('does not end while its computer %s, and is read on after', async (_name, fail) => {
    const h = harness()
    await h.attached()
    h.shell.print('a')
    await h.printed('a')
    fail(h)
    await vi.waitFor(() => expect(h.terminals.state()).toMatchObject([{ attached: false, detached: false }]))
    await settled()
    expect(h.types()).toEqual(['pty.data'])
    h.refuse.with = undefined
    h.there.away()
    await h.there.connect()
    await h.live()
    h.shell.print('b')
    await vi.waitFor(() => expect(h.output()).toMatch(/^ab$/), { timeout: 5000 })
    expect(h.types()).not.toContain('pty.exit')
  })
})

describe('input', () => {
  const write = (h: ReturnType<typeof harness>, data: string) =>
    h.terminals.input(h.node, threadId, ptyId, 'pty.write', { threadId, ptyId, data })
  const sent = (h: ReturnType<typeof harness>) =>
    h.calls.filter((call) => call.method === 'pty.write').map((call) => call.params)

  it('takes the next number the moment the window types, sends without waiting for replies, and cuts a long paste', async () => {
    let running = 0
    let overlapped = false
    const h = harness(async (method) => {
      if (method !== 'pty.write') return {}
      running += 1
      overlapped ||= running > 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      running -= 1
      return { ok: true }
    })
    const paste = 'p'.repeat(ROUTED_PTY_INPUT_MAX_CHARS * 2 + 5)
    await Promise.all([write(h, 'a'), write(h, paste), write(h, 'z')])
    // Calls were in flight together: the numbers, not the replies, are the order.
    expect(overlapped).toBe(true)
    const calls = sent(h)
    expect(calls.map((call) => (call.data as string).length)).toEqual([
      1,
      ROUTED_PTY_INPUT_MAX_CHARS,
      ROUTED_PTY_INPUT_MAX_CHARS,
      5,
      1
    ])
    expect(calls.map((call) => call.data).join('')).toBe(`a${paste}z`)
    // From 1, one after the other, no number twice: a count of the terminal's own, not a clock.
    expect(calls.map((call) => call.seq)).toEqual([1, 2, 3, 4, 5])
  })

  it('refuses a paste too large for the owner’s budget whole, before any of it is sent', async () => {
    const h = harness()
    const paste = 'x'.repeat(ROUTED_PTY_PASTE_MAX_BYTES + 1)
    await expect(write(h, paste)).rejects.toMatchObject({ code: 'paste_too_large' })
    expect(sent(h)).toEqual([])
    // One that fits goes through whole.
    await write(h, 'x'.repeat(ROUTED_PTY_PASTE_MAX_BYTES))
    expect(sent(h).map((call) => (call.data as string).length).reduce((a, b) => a + b, 0)).toBe(
      ROUTED_PTY_PASTE_MAX_BYTES
    )
  })

  it('does not split a character in two', async () => {
    const h = harness()
    // A character outside the basic plane is two code units; the cut falls between them.
    const text = 'x'.repeat(ROUTED_PTY_INPUT_MAX_CHARS - 1) + '😀' + 'y'
    await write(h, text)
    const pieces = sent(h).map((call) => call.data as string)
    expect(pieces.join('')).toBe(text)
    expect(pieces.every((piece) => !/[\ud800-\udbff]$/.test(piece))).toBe(true)
  })

  it('does not let one that failed hold up the ones after it, and never reuses its number', async () => {
    let fail = true
    const h = harness(async (method) => {
      if (method !== 'pty.write') return {}
      if (fail) {
        fail = false
        throw new DomainRpcError('rate_limited', 'Slow down.')
      }
      return { ok: true }
    })
    await expect(write(h, 'a')).rejects.toMatchObject({ code: 'rate_limited' })
    await write(h, 'b')
    expect(sent(h).map((call) => call.seq)).toEqual([1, 2])
  })

  it('counts on from where the owner says it is for a terminal it finds alive', async () => {
    const h = harness()
    h.terminals.ensure(h.node, threadId, ptyId, undefined, 40)
    await write(h, 'a')
    expect(sent(h).map((call) => call.seq)).toEqual([41])
  })

  it('sends again under the next number when the owner says a number was taken before any was accepted', async () => {
    // This computer forgot where the owner is (a restart that never asked): the owner has seen 50.
    const h = harness(async (method, params) => {
      if (method !== 'pty.write') return {}
      return (params.seq as number) <= 50 ? { ok: true, duplicate: true, lastSeq: 50 } : { ok: true }
    })
    await write(h, 'typed')
    expect(sent(h).map((call) => call.seq)).toEqual([1, 51])
    expect(sent(h).map((call) => call.data)).toEqual(['typed', 'typed'])
    // From then on its numbers are the owner's, and nothing is sent twice.
    await write(h, 'next')
    expect(sent(h).at(-1)).toMatchObject({ seq: 52, data: 'next' })
  })

  it('takes "already applied" for an accepted number as a resend whose reply was lost, and does not send it again', async () => {
    let calls = 0
    const h = harness(async (method) => {
      if (method !== 'pty.write') return {}
      calls += 1
      return calls === 1 ? { ok: true } : { ok: true, duplicate: true, lastSeq: 5 }
    })
    await write(h, 'a')
    await write(h, 'b')
    // The second was a duplicate of something the owner had applied: it is not typed a second time.
    expect(sent(h).map((call) => call.seq)).toEqual([1, 2])
  })

  it('gives up with a plain message when the owner and this computer cannot agree', async () => {
    const h = harness(async (method) => (method === 'pty.write' ? { ok: true, duplicate: true, lastSeq: 10 ** 9 } : {}))
    await expect(write(h, 'x')).rejects.toMatchObject({ code: 'terminal_out_of_step' })
  })
})

describe('a terminal no window shows any more (its tab closed; it keeps running there)', () => {
  it('is read no longer, and a window that reads it again gets only what it missed', async () => {
    const h = harness()
    h.shell.print('prompt> ')
    await h.attached()
    await h.printed('prompt> ')
    h.terminals.detach(h.node, ptyId)
    expect(h.terminals.state()).toEqual([expect.objectContaining({ attached: false, detached: true })])
    await vi.waitFor(() => expect(h.there.reading()).toEqual([]))
    // Read again with nothing new: nothing is repeated.
    await h.resize()
    await h.live()
    await settled()
    expect(h.output()).toBe('prompt> ')
    // It printed more while nothing read it: that part, and only that, comes.
    h.terminals.detach(h.node, ptyId)
    h.shell.print('ls')
    await h.resize()
    await h.printed('prompt> ls')
    h.shell.print('!')
    await h.printed('prompt> ls!')
    expect(h.events.every((event) => !('replay' in event.data))).toBe(true)
  })

  it('keeps counting input numbers, so a window typing into it after never reuses one', async () => {
    const h = harness(async (method) => (method === 'pty.write' ? { ok: true } : {}))
    await h.attached()
    await h.terminals.input(h.node, threadId, ptyId, 'pty.write', { threadId, ptyId, data: 'a' })
    h.terminals.detach(h.node, ptyId)
    await h.terminals.input(h.node, threadId, ptyId, 'pty.write', { threadId, ptyId, data: 'b' })
    expect(h.calls.filter((call) => call.method === 'pty.write').map((call) => call.params.seq)).toEqual([1, 2])
  })

  it('is not read again by a reply asked for before it was let go of', async () => {
    const h = harness()
    await h.attached()
    const { node } = h
    const fence = h.terminals.fence(node, ptyId)
    h.terminals.detach(node, ptyId)
    h.terminals.ensure(node, threadId, ptyId, undefined, undefined, false, fence)
    expect(h.terminals.state()).toEqual([expect.objectContaining({ detached: true })])
    // A terminal let go of before it was ever read is fenced the same way.
    const other = 'pty-never-read'
    const before = h.terminals.fence(node, other)
    h.terminals.detach(node, other)
    h.terminals.ensure(node, threadId, other, undefined, undefined, false, before)
    expect(h.terminals.state().map((term) => term.ptyId)).toEqual([ptyId])
    // Asked for again after the detach, it is read.
    h.terminals.ensure(node, threadId, ptyId, undefined, undefined, false, h.terminals.fence(node, ptyId))
    await h.live()
  })

  it('let go of before it was open: read once when a window asks again, and not at all when none does', async () => {
    const again = harness()
    await again.there.connect()
    again.terminals.ensure(again.node, threadId, ptyId)
    again.terminals.detach(again.node, ptyId)
    again.terminals.ensure(again.node, threadId, ptyId)
    await again.live()
    await vi.waitFor(() => expect(again.there.reading()).toHaveLength(1))
    again.shell.print('once')
    await again.printed('once')
    await settled()
    expect(again.output()).toBe('once')

    const gone = harness()
    await gone.there.connect()
    gone.terminals.ensure(gone.node, threadId, ptyId)
    gone.terminals.detach(gone.node, ptyId)
    await settled()
    expect(gone.there.reading()).toEqual([])
    gone.shell.print('unread')
    await settled()
    expect(gone.output()).toBe('')
  })
})

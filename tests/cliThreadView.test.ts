/**
 * The interactive chat's thread in view (`src/cli/interactive/threadView.ts`): switching threads, and printing each reply
 * once. The daemon is a fake; whether the daemon sends a CLI the events of a thread it holds in view is
 * `tests/net/bridge/routed/routerReview.test.ts` and `cliRemoteThreads.test.ts`.
 *
 * Inputs. Switching: a thread of another computer, one of this computer, two switches asked at once, a focus that
 * fails, a read that fails after the focus, the switch after a failed one. Printing: a whole message, updates without
 * and with the turn's end, the turn ending, a resync of the whole transcript, the same message twice, user messages
 * in updates, what the thread held when shown.
 */
import { describe, expect, it, vi } from 'vitest'
import { ReplyPrinter, threadSwitcher } from '../src/cli/interactive/threadView'

const A = 'nod_0y6zn1atms1ah34pk7zyazghm8:aaaaaaaa-1111-2222-3333-444444444444'
const B = 'nod_0y6zn1atms1ah34pk7zyazghm8:bbbbbbbb-1111-2222-3333-444444444444'
const LOCAL = 'cccccccc-1111-2222-3333-444444444444'

function fakeDaemon(fail: { focus?: string; snapshot?: string } = {}) {
  const calls: string[] = []
  const gates = new Map<string, () => void>()
  const request = vi.fn(async (method: string, params: any) => {
    const call = method === 'threads.focus' ? `${params.focused ? 'focus' : 'release'} ${params.threadId}` : `read ${params.threadId}`
    calls.push(call)
    if (method === 'threads.focus' && params.focused && params.threadId === fail.focus) throw new Error('offline')
    if (method === 'thread.snapshot' && params.threadId === fail.snapshot) throw new Error('gone')
    if (method === 'thread.snapshot' && gates.has(params.threadId)) await new Promise<void>((resolve) => gates.set(params.threadId, resolve))
    return method === 'thread.snapshot' ? { messages: [{ id: `old-${params.threadId}` }] } : { routed: true, focused: true }
  })
  return { request, calls, hold: (id: string) => gates.set(id, () => undefined), release: (id: string) => gates.get(id)!() }
}

describe('threadSwitcher', () => {
  it('takes a thread of another computer in view, reads it, commits, then lets the one before go', async () => {
    const daemon = fakeDaemon()
    const view = threadSwitcher(daemon, () => undefined)
    let current = ''
    await view.show(A, () => (current = A))
    await view.show(B, () => (current = B))
    await view.show(LOCAL, () => (current = LOCAL))
    expect(current).toBe(LOCAL)
    expect(daemon.calls).toEqual([`focus ${A}`, `read ${A}`, `focus ${B}`, `read ${B}`, `release ${A}`, `read ${LOCAL}`, `release ${B}`])
  })

  it('runs switches asked at once one after the other, in order', async () => {
    const daemon = fakeDaemon()
    const view = threadSwitcher(daemon, () => undefined)
    const committed: string[] = []
    daemon.hold(A)
    const first = view.show(A, () => committed.push(A))
    const second = view.show(B, () => committed.push(B))
    await vi.waitFor(() => expect(daemon.calls).toEqual([`focus ${A}`, `read ${A}`]))
    daemon.release(A)
    await Promise.all([first, second])
    expect(committed).toEqual([A, B])
    expect(daemon.calls).toEqual([`focus ${A}`, `read ${A}`, `focus ${B}`, `read ${B}`, `release ${A}`])
  })

  it('a failed switch commits nothing, keeps the thread before in view, and does not hold up the next', async () => {
    const daemon = fakeDaemon({ focus: B, snapshot: LOCAL })
    const view = threadSwitcher(daemon, () => undefined)
    const committed: string[] = []
    await view.show(A, () => committed.push(A))
    await expect(view.show(B, () => committed.push(B))).rejects.toThrow('offline')
    await expect(view.show(LOCAL, () => committed.push(LOCAL))).rejects.toThrow('gone')
    expect(committed).toEqual([A])
    expect(daemon.calls).not.toContain(`release ${A}`)
    // A read that fails after the focus lets that focus go.
    const after = fakeDaemon({ snapshot: B })
    const other = threadSwitcher(after, () => undefined)
    await expect(other.show(B, () => committed.push(B))).rejects.toThrow('gone')
    expect(after.calls).toEqual([`focus ${B}`, `read ${B}`, `release ${B}`])
    // The next switch still runs.
    await view.show(B.replace('bbbbbbbb', 'dddddddd'), () => committed.push('D'))
    expect(committed).toEqual([A, 'D'])
  })

  it('hands what the thread held to the printer, so it is not printed again', async () => {
    const shown = vi.fn()
    await threadSwitcher(fakeDaemon(), shown).show(A, () => undefined)
    expect(shown).toHaveBeenCalledWith([{ id: `old-${A}` }])
  })
})

describe('ReplyPrinter', () => {
  const printer = () => {
    const lines: string[] = []
    return { lines, printer: new ReplyPrinter((line) => lines.push(line)) }
  }

  it('prints a whole message once, a user\'s as "you>"', () => {
    const { lines, printer: p } = printer()
    p.event('thread.message', { message: { id: 'u1', role: 'user', content: 'Hi' } })
    p.event('thread.message', { message: { id: 'a1', role: 'assistant', content: 'Hello.' } })
    p.event('thread.message', { message: { id: 'a1', role: 'assistant', content: 'Hello.' } })
    expect(lines).toEqual(['you> Hi', 'Hello.'])
  })

  it('prints a reply that arrives as updates once, with its last text, when its turn ends', () => {
    const { lines, printer: p } = printer()
    p.event('thread.message-updated', { message: { id: 'a1', role: 'assistant', content: 'Work' } })
    p.event('thread.message-updated', { message: { id: 'a1', role: 'assistant', content: 'Working on it.' } })
    expect(lines).toEqual([])
    p.event('turn.completed', {})
    p.event('thread.message-updated', { message: { id: 'a1', role: 'assistant', content: 'Working on it.' } })
    p.event('turn.completed', {})
    expect(lines).toEqual(['Working on it.'])
  })

  it('prints a message marked as the turn\'s end at once, and never a user message from updates', () => {
    const { lines, printer: p } = printer()
    p.event('thread.messages', { messages: [{ id: 'u1', role: 'user', content: 'Go' }, { id: 'a1', role: 'assistant', content: 'Done.', turnEnd: {} }] })
    expect(lines).toEqual(['Done.'])
  })

  it('does not print again what the thread held when shown, when the whole transcript comes again', () => {
    const { lines, printer: p } = printer()
    p.seen([{ id: 'a0', role: 'assistant', content: 'Earlier.' }])
    p.event('thread.messages', { messages: [{ id: 'a0', role: 'assistant', content: 'Earlier.', turnEnd: {} }, { id: 'a1', role: 'assistant', content: 'New.', turnEnd: {} }] })
    expect(lines).toEqual(['New.'])
  })
})

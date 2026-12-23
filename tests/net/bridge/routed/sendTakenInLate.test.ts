/**
 * A send that waits inside the computer that runs the thread, as while a folder there does not answer. The window asks
 * whether the message arrived (`orchestrator.sendAccepted`), and "no" would give its text back while it may yet run.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanupAll, linked, scriptTurns } from './routerFixture'

afterAll(cleanupAll)

let t: Awaited<ReturnType<typeof linked>>
let turns = 0
beforeAll(async () => {
  t = await linked({ startDaemons: true })
  scriptTurns(t.owner, async () => { turns += 1; return 'Resumed.' })
}, 120_000)

/** Holds every send inside the thread's computer, before anything is kept, until it is released. */
function holdSends() {
  const orchestrator = t.owner.orchestrator
  const real = orchestrator.send.bind(orchestrator)
  const entered = Promise.withResolvers<void>()
  const folder = Promise.withResolvers<void>()
  const spy = vi.spyOn(orchestrator, 'send').mockImplementation(async (...args) => {
    entered.resolve()
    await folder.promise
    return real(...args)
  })
  return { entered: entered.promise, release: () => folder.resolve(), restore: () => { folder.resolve(); spy.mockRestore() } }
}

describe('a send the other computer is still taking in', () => {
  it.each(['stays open', 'drops'] as const)('is neither there nor missing until that computer is done with it, when the connection %s', async (link) => {
    const threadId = t.qualified(t.thread().id)
    const clientRequestId = `held-${link}`
    const accepted = () => t.dispatch('orchestrator.sendAccepted', { threadId, clientRequestId })
    const held = holdSends()
    const before = turns
    try {
      const send = t.dispatch('orchestrator.send', { threadId, content: 'resume', clientRequestId, source: 'gui' }).catch((error: unknown) => error)
      await held.entered
      if (link === 'drops') (t.caller.net.session(t.node) as unknown as { close(code: string): void }).close('peer_offline')
      // A lost connection comes back by itself; until then the question has no answer, which is not a "no" either.
      await vi.waitFor(async () => expect(await accepted()).toEqual({ accepted: false, pending: true }), { timeout: 30_000, interval: 200 })
      held.release()
      await send
      await vi.waitFor(async () => expect(await accepted()).toEqual({ accepted: true }), { timeout: 20_000 })
      await vi.waitFor(() => expect(turns).toBe(before + 1), { timeout: 20_000 })
    } finally {
      held.restore()
    }
  }, 90_000)

  it('is missing when that computer never got it', async () => {
    const threadId = t.qualified(t.thread().id)
    expect(await t.dispatch('orchestrator.sendAccepted', { threadId, clientRequestId: 'never-sent' })).toEqual({ accepted: false })
  })
})

/**
 * The caller's router, over two real daemons: a window of one computer works on a thread the other
 * computer runs. The actions arrive on the owner as the owner's own handlers run them, the answers
 * come back with qualified ids, and the thread's events reach the caller's windows in order.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localOnlyRefusal } from '../../../../src/shared/bridge/computerErrors'
import { cleanupAll, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked()
}, 120_000)
afterAll(cleanupAll)

describe('what a window sends', () => {
  it('refuses what may not route: a caller that is neither a window nor the command line, two computers in one call, and the paths that stay on the computer', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    // Only a window and the command line route (the command line's call: routerReview.test.ts); any other caller, such
    // as a call that came from another computer, never does.
    for (const clientType of ['test', 'bridge'] as const)
      expect(
        await t.refused(t.dispatch('threads.rename', { threadId: id, name: 'x' }, t.connection('c', clientType)))
      ).toMatchObject({ code: 'forbidden' })
    // A call that reaches the daemon with no connection at all (the Bridge's own backend) does not route either.
    expect(await t.refused(t.dispatch('threads.rename', { threadId: id, name: 'x' }, null as never))).toMatchObject({ code: 'forbidden' })
    expect(t.owner.threads.getThread(thread.id)!.name).not.toBe('x')
    // One call cannot span a computer and this one.
    const local = t.caller.threads.createThread('Local')
    expect(
      await t.refused(t.dispatch('pullRequests.create', { threadId: id, originThreadId: local.id, title: 't' }))
    ).toMatchObject({ code: 'mixed_computers' })
    // Permanent delete stays on the computer that runs the thread. The refusal is the one a window shows as a message
    // naming that computer (`localOnlyRefusal`).
    const purge = await t.refused(t.dispatch('threads.purge', { threadId: id }))
    expect(purge).toMatchObject({ code: 'not_available_remotely' })
    const refusal = localOnlyRefusal(purge)
    expect(refusal).toMatchObject({ node: t.node, method: 'threads.purge' })
    expect(refusal!.message).toBe(`This happens on ${refusal!.name}, not from here.`)
    // A thread of this computer is not routed to itself.
    expect(
      await t.refused(t.dispatch('threads.rename', { threadId: `${t.callerSelf}:${local.id}`, name: 'x' }))
    ).toMatchObject({ code: 'invalid_params' })
  }, 60_000)

  it('never routes settings: another computer\'s settings can be neither read nor set from this one', async () => {
    const thread = t.thread()
    const before = t.owner.settings.get().appearance.theme
    const theme = before === 'dark' ? 'light' : 'dark'
    for (const method of ['settings.set', 'settings.get'])
      expect(await t.refused(t.dispatch(method, { threadId: t.qualified(thread.id), partial: { appearance: { theme } } })), method).toMatchObject({
        code: 'not_available_remotely'
      })
    expect(t.owner.settings.get().appearance.theme).toBe(before)
    // Without a thread of the other computer, the call is this computer's own: the owner's setting stays as it was.
    const callerBefore = t.caller.settings.get().appearance.theme
    await t.dispatch('settings.set', { partial: { appearance: { theme } } })
    expect(t.caller.settings.get().appearance.theme).toBe(theme)
    expect(t.owner.settings.get().appearance.theme).toBe(before)
    await t.dispatch('settings.set', { partial: { appearance: { theme: callerBefore } } })
  }, 60_000)
})

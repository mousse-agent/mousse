/**
 * Who may see and drive a thread's live browser on the owner (`OwnerRoutes.assertBrowserAccess`, #2706), over two real
 * daemons linked by a real Net session: only the owner's own paired computer, while it may work on threads here and
 * the thread is one this computer shares. Every call reads the pairing, the switches and the thread again.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { forbiddenReason, newId, type NodeId } from '../../../../src/shared/net'
import { cleanupAll, linked } from './routerFixture'

afterEach(cleanupAll)

/** What the gate refused with: the code, and the reason a routed refusal carries. */
function refusal(check: () => void): { code?: string; reason?: string } | undefined {
  try {
    check()
  } catch (error) {
    const thrown = error as { code?: string; details?: unknown }
    return { code: thrown.code, reason: forbiddenReason(thrown.details) }
  }
  return undefined
}

async function setup() {
  const t = await linked()
  const routes = t.insideOwner.routes
  // The caller exactly as the owner authenticated it on the session it serves.
  const peer = t.owner.net.session(t.callerNode as NodeId).peer
  const policy = (change: Record<string, unknown>) =>
    t.owner.net.request('bridge.policy', { node: t.callerNode, ...change })
  return { ...t, routes, peer, policy }
}

describe('a thread browser on the owner', () => {
  it('is reachable from an own paired computer only while it may work on threads here', async () => {
    const { routes, peer, policy, owner, thread } = await setup()
    const shared = thread('Shared').id
    const check = (caller = peer, id = shared) => refusal(() => routes.assertBrowserAccess(caller, id))

    expect(check()).toBeUndefined()

    // Inputs: per-device Work on threads, the owner's global switch, Block, another person's device, a removed pairing.
    // Each is changed after a call went through: the next call is refused, with nothing remembered from before.
    await policy({ work: false })
    expect(check()).toEqual({ code: 'forbidden', reason: 'work_off' })
    // A refused device learns nothing about threads: an unknown one is refused the same way.
    expect(check(peer, 'no-such-thread')).toEqual({ code: 'forbidden', reason: 'work_off' })
    await policy({ work: true })
    expect(check()).toBeUndefined()

    await owner.net.request('bridge.workOnThreads', { enabled: false })
    expect(check()).toEqual({ code: 'forbidden', reason: 'setting_off' })
    await owner.net.request('bridge.workOnThreads', { enabled: true })
    expect(check()).toBeUndefined()

    // Another person's device: the same node and delegation, but not the owner's account.
    expect(check({ ...peer, user: newId('user') })?.code).toBe('forbidden')

    await policy({ blocked: true })
    expect(check()).toEqual({ code: 'forbidden', reason: 'blocked' })
    await policy({ blocked: false })
    await vi.waitFor(() => expect(check()).toBeUndefined(), { timeout: 15_000 })

    // A pairing that was removed: the delegation it signed in with is no longer on the owner's list.
    await owner.net.request('bridge.revoke', { node: peer.node })
    expect(check()?.code).toMatch(/^(revoked|bad_delegation)$/)
  }, 120_000)

  it('is unknown for a private thread, anything below one, a personal bot thread and a missing thread', async () => {
    const { routes, peer, owner, thread } = await setup()
    const check = (id: string) => refusal(() => routes.assertBrowserAccess(peer, id))
    const threads = owner.threads
    const shared = thread('Shared')
    const secret = threads.createThread('Secret', undefined, undefined, { started: true, localOnly: true })
    const below = threads.createThread('Below secret', undefined, undefined, {
      lineage: { parentThreadId: secret.id, rootThreadId: secret.id, relationship: 'subagent' }
    })
    const sharedChild = threads.createThread('Below shared', undefined, undefined, {
      lineage: { parentThreadId: shared.id, rootThreadId: shared.id, relationship: 'subagent' }
    })
    const bot = threads.ensureExecutionThread('bot:b1', 'Alpha bot', undefined, undefined, { botOwned: true })

    const unknown = { code: 'thread_not_found', reason: undefined }
    expect(check(secret.id)).toEqual(unknown)
    expect(check(below.id)).toEqual(unknown)
    expect(check(bot.id)).toEqual(unknown)
    expect(check('no-such-thread')).toEqual(unknown)
    expect(check('')).toEqual(unknown)
    // The control rows: a shared thread and a subagent of one pass.
    expect(check(shared.id)).toBeUndefined()
    expect(check(sharedChild.id)).toBeUndefined()
  }, 120_000)
})

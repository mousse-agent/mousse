/**
 * `/goal` on a thread of another computer (issue #2202): a window here sets, adopts and continues the goal there through
 * the routed `threads.goal`, and every turn the goal starts runs at no more than the limit that computer gives this
 * device, however the thread is set. A person at that computer who continues the goal lifts the limit. An owner from
 * before the row says to update it.
 *
 * Two real daemons over a real Net session; the owner's turns run on a scripted provider (hand-authored: it proves
 * Mousse's side only) whose agent never reports, so each goal ends stuck after two goal turns.
 *
 * Who starts the goal's turns, as rows: the device sets it; the device adopts it for its new chat and sends the first
 * message; the device continues it; a goal turn already waits when the device continues it; a person at that computer
 * continues it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { RoutedClient, type RoutedClientDeps } from '../../../../src/mms/bridge/routed/RoutedClient'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import { testHarness } from '../../../../src/mms/run/testkit/harness'
import type { NodeId } from '../../../../src/shared/net'
import { stoppedGoal } from '../../../../src/shared/threadGoal'
import { PI, piAdapter } from '../../../run/phase6Fixture'
import { cleanupAll, linked } from './routerFixture'

afterAll(cleanupAll)

let t: Awaited<ReturnType<typeof linked>>
/** Holds a turn whose prompt is `hold` until released. */
let hold = Promise.withResolvers<void>()

beforeAll(async () => {
  t = await linked()
  // The owner lets this device run turns in Ask at most.
  await t.owner.net.request('bridge.policy', { node: t.callerNode, maxPermissionMode: 'ask' })
  t.owner.orchestrator.setHarness(testHarness({
    adapters: [piAdapter(async (input) => {
      if (input.prompt === 'hold') await hold.promise
      return 'done'
    })],
    profileHome: t.owner.getProfileHomeDir()
  }))
}, 120_000)

/** A thread of the owner at Full access, on the scripted model. */
function fullThread(name: string) {
  const thread = t.thread(name)
  t.owner.orchestrator.setThreadModelOverride(thread.id, PI)
  t.owner.orchestrator.setThreadPermissionMode(thread.id, 'full')
  return thread
}
const goalOf = (id: string) => t.owner.threads.getThread(id)?.goal
const runsOf = (id: string) => [...t.owner.runEngine.listRuns(id)].sort((a, b) => a.ordinal - b.ordinal)
const modeOf = (runId: string) => t.owner.runEngine.bindingForRun(runId)?.policy.permissionMode
/** The mode each turn the goal started ran in, oldest first. */
const goalTurnModes = (id: string) => runsOf(id).filter((run) => run.source === 'goal').map((run) => modeOf(run.runId))
const idle = (id: string) => !t.owner.runEngine.getActiveRun(id) && t.owner.orchestrator.listQueue(id).length === 0
/** The goal is stuck (its agent never reports) after `turns` goal turns, and nothing more runs. */
const stuckAfter = (id: string, turns: number) =>
  vi.waitFor(() => {
    expect(goalOf(id)?.state).toBe('stuck')
    expect(goalTurnModes(id)).toHaveLength(turns)
    expect(idle(id)).toBe(true)
  }, { timeout: 30_000, interval: 50 })
/** A person at a window of the owner itself. */
const atOwner = (method: string, params: Record<string, unknown>) =>
  dispatchMethod({
    mms: t.owner,
    connection: { id: 'owner-window', clientType: 'gui', capabilities: new Set(), binding: { profileId: t.owner.profileId, epoch: 1 } },
    globalSequence: () => 0
  }, method, params)

describe('a goal set from another computer', () => {
  it('runs every turn the device sets or continues at no more than its limit, and a person there lifts the limit', async () => {
    const thread = fullThread('Set from here')
    const id = t.qualified(thread.id)

    await t.dispatch('threads.goal', { threadId: id, action: 'set', text: 'Ship it' })
    await stuckAfter(thread.id, 2)
    expect(goalTurnModes(thread.id)).toEqual(['ask', 'ask'])

    await t.dispatch('threads.goal', { threadId: id, action: 'continue' })
    await stuckAfter(thread.id, 4)
    expect(goalTurnModes(thread.id)).toEqual(['ask', 'ask', 'ask', 'ask'])

    // Continued by a person at that computer: its turns run in the thread's own mode again.
    await atOwner('threads.goal', { threadId: thread.id, action: 'continue' })
    await stuckAfter(thread.id, 6)
    expect(goalTurnModes(thread.id).slice(4)).toEqual(['full', 'full'])
  }, 90_000)

  it('runs the turns after the first message of a new chat whose goal the device adopted at no more than its limit', async () => {
    const thread = fullThread('New chat')
    const id = t.qualified(thread.id)

    await t.dispatch('threads.goal', { threadId: id, action: 'adopt', text: 'Ship it' })
    await t.dispatch('orchestrator.send', { threadId: id, content: 'Ship it', clientRequestId: 'goal-first-message' })
    await stuckAfter(thread.id, 2)
    // The device's own message, then the two turns the goal started.
    expect(runsOf(thread.id).map((run) => modeOf(run.runId))).toEqual(['ask', 'ask', 'ask'])
  }, 60_000)

  it('starts a goal turn that already waited when the device continued the goal at no more than its limit', async () => {
    const thread = fullThread('Waiting turn')
    hold = Promise.withResolvers<void>()
    // A person there runs a turn, and sets a goal while it runs: the goal's first turn waits in the queue, with no limit.
    const holding = t.owner.orchestrator.send('hold', false, { threadId: thread.id, source: 'gui' })
    await vi.waitFor(() => expect(runsOf(thread.id).map((run) => modeOf(run.runId))).toEqual(['full']), { timeout: 15_000 })
    await atOwner('threads.goal', { threadId: thread.id, action: 'set', text: 'Ship it' })
    const waiting = () => t.owner.orchestrator.listQueue(thread.id).map((item) => [item.source, item.permissionMode])
    expect(waiting()).toEqual([['goal', undefined]])
    // The goal stops while that turn still waits (as a failed turn stops it), and the device continues it: the waiting
    // turn is the one that runs next.
    t.owner.threads.updateThreadMeta(thread.id, { goal: stoppedGoal(goalOf(thread.id)!, 'error', new Date().toISOString()) }, { touch: false })
    await t.dispatch('threads.goal', { threadId: t.qualified(thread.id), action: 'continue' })
    expect(waiting()).toEqual([['goal', undefined]])
    hold.resolve()
    await holding

    await stuckAfter(thread.id, 2)
    expect(goalTurnModes(thread.id)).toEqual(['ask', 'ask'])
  }, 60_000)

  it('says to update Mousse on a computer from before the row', async () => {
    const thread = fullThread('Older computer')
    // A client whose owner advertises every row but `threads.goal`, as a computer from before it does.
    const older = new RoutedClient({
      session: (node: NodeId) => {
        const real = t.caller.net.session(node)
        return new Proxy(real, {
          get: (target, key, receiver) => {
            if (key !== 'rpc') {
              const value = Reflect.get(target, key, receiver)
              return typeof value === 'function' ? value.bind(target) : value
            }
            return async (method: string, params: unknown, options: unknown) => {
              const answer = await target.rpc(method, params, options as never)
              if (method !== 'net.info') return answer
              const info = answer as { routed: Record<string, number> }
              const { 'threads.goal': _goal, ...routed } = info.routed
              return { ...info, routed }
            }
          }
        }) as never
      },
      computer: (node) => t.router.computer(node),
      signal: new AbortController().signal,
      // A wait for the computer listens to the router's own directory, as the router's client does.
      changed: (t.router.client as unknown as { deps: Pick<RoutedClientDeps, 'changed'> }).deps.changed
    })
    const router = t.router as unknown as { client: RoutedClient }
    const current = router.client
    router.client = older
    try {
      const refusal = await t.refused(t.dispatch('threads.goal', { threadId: t.qualified(thread.id), action: 'set', text: 'Ship it' }))
      expect(refusal).toMatchObject({ code: 'computer_outdated', details: { method: 'threads.goal' } })
      expect(refusal.message).toMatch(/^Update Mousse on .+ to do this\.$/)
    } finally {
      router.client = current
    }
    expect(goalOf(thread.id)).toBeUndefined()
  }, 30_000)
})

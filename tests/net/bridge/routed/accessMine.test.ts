/**
 * `bridge.access.mine`: one computer asks another what it may do there, and Settings → Devices shows the answer under
 * "This computer may do there". Over two real daemons linked by Bridge (the keeper and a member), each answer is
 * checked against what the member's real calls then get: the answer comes from the same checks.
 */
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { NetError, newId } from '../../../../src/shared/net'
import type { BridgeAccessThere } from '../../../../src/shared/net/local'
import { mine, peopleOf } from '../../../access/people'
import { cleanupAll, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked()
}, 120_000)
afterAll(cleanupAll)

/** What the member's Devices page is told about the keeper. */
const there = async () => (await t.callerComputer.dispatch('bridge.access.there', { node: t.node }, true)) as BridgeAccessThere
const access = async () => {
  const answer = await there()
  if (answer.state !== 'known') throw new Error(`Expected an answer, got ${JSON.stringify(answer)}`)
  return answer.access
}
/** A real call from the member to the keeper. */
const call = (method: string, params: unknown) =>
  t.session().rpc(method, params, { id: newId('rpc'), deadlineMs: 15_000, idem: newId('rpc') })
/** The keeper's registered remote methods, to stand in for another build. */
const registry = () =>
  (t.owner.net.runtime().rpc as unknown as { registry: Map<string, { handle: (...args: unknown[]) => Promise<unknown> }> }).registry
const refusedWith = (reason: string) => ({ code: 'forbidden', details: { reason } })

describe('what this computer may do there', () => {
  it.each([
    ['full', { off: false, threads: true, work: true, terminal: true, bots: 'full' }, undefined, undefined],
    ['read', { off: false, threads: true, work: false, terminal: false, bots: 'off' }, undefined, 'read_only'],
    ['off', { off: false, blocked: true, threads: false, work: false, terminal: false, bots: 'off' }, 'off', 'off']
  ] as const)('says %s as its real calls find it', async (level, said, list, rename) => {
    t.may(level)
    onTestFinished(() => t.may('full'))
    expect(await access()).toMatchObject({ v: 1, level, isMe: false, ...said })
    const thread = t.thread('Plan')
    for (const [method, params, refusal] of [['routed.threads.list', {}, list], ['routed.threads.rename', { threadId: thread.id, name: 'Changed' }, rename]] as const)
      if (refusal) await expect(call(method, params), method).rejects.toMatchObject(refusedWith(refusal))
      else expect(await call(method, params), method).toMatchObject({ ok: true })
  }, 60_000)

  it("says it is one of its owner's own", async () => {
    mine(peopleOf(t.owner), t.callerNode)
    onTestFinished(() => t.may('full'))
    expect(await access()).toMatchObject({ level: 'full', isMe: true })
  }, 60_000)

  it('a refusal with no reason from a computer that has the call is a refusal, not an older build', async () => {
    // As a grant there that does not cover the call: refused with no reason, as the dispatcher refuses a missing capability.
    const entry = registry().get('bridge.access.mine')!
    const handle = entry.handle
    entry.handle = async () => { throw new NetError('forbidden') }
    try {
      expect(await there()).toEqual({ state: 'refused' })
    } finally {
      entry.handle = handle
    }
  }, 60_000)

  it('a computer on a build from before the call is unknown', async () => {
    // As a build from before the call: the keeper does not have it, and its net.info does not name it.
    const info = registry().get('net.info')!
    const handle = info.handle
    info.handle = async (...args) => { const { access: _access, ...older } = (await handle(...args)) as Record<string, unknown>; return older }
    registry().delete('bridge.access.mine')
    expect(await there()).toEqual({ state: 'unknown', reason: 'older' })
  }, 60_000)
})

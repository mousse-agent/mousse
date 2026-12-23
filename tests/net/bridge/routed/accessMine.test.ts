/**
 * `bridge.access.mine`: one computer asks another what it may do there, and Settings → Devices shows the answer under
 * "This computer may do there". Over two real daemons linked by Bridge (the keeper and a member), each answer is
 * checked against what the member's real calls then get: the answer comes from the same checks.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { NetError, newId } from '../../../../src/shared/net'
import { accessPreset } from '../../../../src/shared/net/accessPresets'
import type { BridgeAccessThere } from '../../../../src/shared/net/local'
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
const refusedWith = (reason: string) => ({ code: 'policy_denied', details: { reason } })

describe('what this computer may do there', () => {
  it('reports the defaults, and the work they allow passes', async () => {
    expect(await access()).toMatchObject({ v: 1, off: false, blocked: false, threads: true, work: true, terminal: false, editor: false, bots: 'use', maxPermissionMode: 'accept_edits' })
    const thread = t.thread('Plan')
    expect(await call('routed.threads.pin', { threadId: thread.id, pinned: true })).toMatchObject({ ok: true })
  }, 60_000)

  it('after the keeper picks View and chat, reports work off, and a work call is refused while reads pass', async () => {
    await t.policy({ ...accessPreset('view').fields })
    try {
      expect(await access()).toMatchObject({ threads: true, work: false, terminal: false, editor: false })
      const thread = t.thread('Read only')
      await expect(call('routed.threads.rename', { threadId: thread.id, name: 'Changed' })).rejects.toMatchObject(refusedWith('work_off'))
      expect(await call('routed.threads.list', {})).toMatchObject({ ok: true })
    } finally {
      await t.policy({ ...accessPreset('work').fields })
    }
  }, 60_000)

  it('a device with Full access here reports Full', async () => {
    await t.policy({ maxPermissionMode: 'full' })
    try {
      expect(await access()).toMatchObject({ bots: 'full' })
    } finally {
      await t.policy({ maxPermissionMode: 'accept_edits' })
    }
  }, 60_000)

  it('with "Let my other devices work here" off on the keeper, reports no threads, and thread calls are refused', async () => {
    await t.workOnThreads(false)
    try {
      expect(await access()).toMatchObject({ off: true, threads: false, work: false, terminal: false, editor: false })
      await expect(call('routed.threads.list', {})).rejects.toMatchObject(refusedWith('setting_off'))
    } finally {
      await t.workOnThreads(true)
    }
  }, 60_000)

  it('blocked there, says so, and every thread call is refused', async () => {
    await t.policy({ blocked: true })
    try {
      expect(await access()).toMatchObject({ off: false, blocked: true, threads: false, work: false })
      await expect(call('routed.threads.list', {})).rejects.toMatchObject(refusedWith('blocked'))
    } finally {
      await t.policy({ blocked: false })
    }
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

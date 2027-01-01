/**
 * A Connect made while a start's recovery still waits on the helper sends its `join` once: the recovery, which
 * resumes the pairings left unfinished, never sends that join again while it waits (no second `join` with the same
 * ticket). Over the fake helper, whose ops a test holds from the helper's start.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { Fabric, approveAll, eventually, rowFor } from './checks/harness'
import type { FakeHelper } from './fakeHelper'

describe('a Connect made while a start’s recovery waits on the helper', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 60_000)

  // `grants.list`: the recovery waits on its grants, before it lists what to resume. `join.status`: on its Pair with
  // IP outcomes, after it listed them.
  it.each(['grants.list', 'join.status'])('sends its join once when the recovery waits on %s', async (op) => {
    const owner = await fabric.computer(`once-owner-${op}`)
    const caller = await fabric.computer(`once-caller-${op}`)
    let helper: FakeHelper | undefined
    let releaseRecovery = (): void => undefined
    let releaseJoin = (): void => undefined
    fabric.network.onHelper = (made) => {
      if (made.identity !== caller.endpoint) return
      helper = made
      // The first `grants.list` is not the recovery's: the service reads the roles with it before it uses the helper.
      releaseRecovery = made.hold(op, op === 'grants.list' ? 1 : 0)
      releaseJoin = made.hold('join')
    }
    try {
      await fabric.restartHelper(caller)
    } finally {
      fabric.network.onHelper = undefined
    }
    const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
    const stopApproving = approveAll(owner)
    try {
      const joined = caller.dispatch('netEngine.join', { ticket: invite.uri, access: { level: 'full' } }, true)
      await eventually(() => expect(helper!.held('join')).toBe(1))
      expect(rowFor(caller, owner)?.state).toBe('consented')
      // The recovery goes on and lists what to resume, the Connect's row among them.
      releaseRecovery()
      await eventually(() =>
        expect(helper!.requests.some((request) => request.op === 'join.status' && request.ticket_hash === undefined)).toBe(true)
      )
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(helper!.held('join')).toBe(1)
      releaseJoin()
      await joined
      await eventually(() => expect(rowFor(caller, owner)?.state).toBe('connected'))
      expect(helper!.requests.filter((request) => request.op === 'join')).toHaveLength(1)
    } finally {
      stopApproving()
      releaseRecovery()
      releaseJoin()
    }
  }, 60_000)
})

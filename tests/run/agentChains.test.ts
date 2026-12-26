/**
 * The chain record (issue #1442): a run a person or a schedule started begins a chain, and every run that carries its
 * work on stays in it. The end-to-end paths (thread_send, thread_create, notes, notices, Continue and Stop) are in
 * threadActionsDaemon, threadCreateDaemon, threadSettleNoticeDaemon and queueEditDaemon.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { chainIdOf } from '../../src/mms/run/AgentChains'
import { postNote } from '../../src/mms/run/mcp/appTools/threadNotes'
import type { AgentActor, AgentNotePayload } from '../../src/mms/run/types'
import { delegationFixture, type DelegationFixture } from './delegationFixture'
import { pauseChainsAt, spendChain, TEST_CHAIN_PAUSE } from './chainFixture'

describe('the chain a run belongs to', () => {
  let f: DelegationFixture | undefined
  afterEach(() => {
    f?.dispose()
    f = undefined
  })

  const started = (fx: DelegationFixture, runId: string) => {
    fx.engine.markStarting(runId)
    return fx.engine.markRunning(runId)
  }
  const dispatch = async (fx: DelegationFixture, threadId: string, key: string, source: string, extra: { actor?: AgentActor; continuationOfRunId?: string } = {}) => {
    const sent = await fx.engine.dispatch({ kind: 'send', starter: 'local', threadId, clientRequestId: key, source, ...extra })
    if (sent.status !== 'accepted') throw new Error(`${source} send rejected`)
    return sent.runId
  }

  it('a person\'s message starts a chain of its own and gives the chain the thread was in a new budget', async () => {
    f = delegationFixture()
    const root = started(f, await dispatch(f, 'p', 'first', 'gui'))
    const chainId = chainIdOf(f.store, root.runId)
    expect(chainId).toBe(`chain:${root.runId}`)
    spendChain(f.engine, chainId, 'p', 'q')
    expect(f.engine.chains.get(chainId)).toMatchObject({ used: TEST_CHAIN_PAUSE, rootThreadId: 'p' })
    f.engine.markTerminal(root.runId, 'completed')
    // A provider's continuation is not a person: the budget stays spent.
    started(f, await dispatch(f, 'p', 'continuation', 'provider-continuation'))
    expect(f.engine.chains.get(chainId)?.used).toBe(TEST_CHAIN_PAUSE)

    const person = await dispatch(f, 'p', 'person', 'gui')
    expect(f.engine.getRun(person)?.outcome?.agentChain).toBeUndefined()
    expect(f.engine.chains.get(chainId)).toMatchObject({ used: 0, total: TEST_CHAIN_PAUSE })
    // Agents still in that chain (on other threads) go on in the new budget.
    expect(f.engine.chains.admit({ chainId, senderThreadId: 'q', senderRunId: null, targetThreadId: 'r', kind: 'work', requestKey: 'after', payload: null })).toMatchObject({ status: 'go', seq: 1 })
  })

  it('a follow-up on an existing subagent stays in the chain of the parent run that sent it', async () => {
    f = delegationFixture()
    const actor: AgentActor = { kind: 'agent', threadId: 'sender', runId: 'run:sender', toolCallId: 'mcp:t', hops: 1, chain: 'chain:run:origin' }
    const parent = started(f, await dispatch(f, 'parent', 'agent-send', 'mcp', { actor }))
    const child = await f.delegate(parent.runId, 'call-1')
    f.finish(child.childRunId)
    const followUp = await f.engine.dispatch({
      kind: 'send', starter: 'local', threadId: 'child-1', clientRequestId: 'follow-up', source: 'delegation', prompt: 'again',
      delegation: { parentThreadId: 'parent', parentRunId: parent.runId, prompt: 'again', wake: 'always' }
    })
    expect(followUp.status).toBe('accepted')
    // Not a chain of its own, with a fresh budget for the child to spend.
    expect(f.engine.getRun((followUp as { runId: string }).runId)?.outcome?.agentChain).toBe('chain:run:origin')
  })

  it('a wake takes the chain of the note that woke it, not the chain of the thread\'s last run', async () => {
    f = delegationFixture()
    const own = started(f, await dispatch(f, 'p', 'person', 'gui'))
    f.engine.markTerminal(own.runId, 'completed')
    const actor: AgentActor = { kind: 'agent', threadId: 'q', runId: 'run:q', toolCallId: 'mcp:t', hops: 1, chain: 'chain:run:origin' }
    const sender = started(f, await dispatch(f, 's', 'agent-send', 'mcp', { actor }))
    const note: AgentNotePayload = { kind: 'agent_note', senderThreadId: 's', senderRunId: sender.runId, senderTitle: null, senderAccess: 'agent', from: 'sibling', text: 'look at this', attention: 'needed' }
    postNote(f.engine, 'note:1', note, 'p', 'local')
    const wake = f.reconciler.runOnce().wakes.wakes[0]
    expect(f.engine.getRun(wake)).toMatchObject({ threadId: 'p', source: 'wake', outcome: { agentChain: 'chain:run:origin' } })
  })

  it('a turn a provider starts itself stays in the chain, and at the count, of the run whose task it reports on', async () => {
    f = delegationFixture()
    const agents = started(f, await dispatch(f, 'p', 'from-agent', 'mcp', { actor: { kind: 'agent', threadId: 'sender', runId: 'run:sender', toolCallId: 'mcp:t', hops: 3, chain: 'chain:run:origin' } }))
    f.engine.markTerminal(agents.runId, 'completed')
    f.engine.markTerminal(started(f, await dispatch(f, 'p', 'person', 'gui')).runId, 'completed')
    const sent = await f.engine.dispatch({ kind: 'send', starter: 'local', threadId: 'p', clientRequestId: 'continuation', source: 'provider-continuation', noticeRuns: [agents.runId] })
    expect(f.engine.getRun((sent as { runId: string }).runId)?.outcome).toMatchObject({ agentHops: 3, agentChain: 'chain:run:origin' })
  })

  it('a held message leaves its hold only with the run that sends it, counted once, and is never sent twice', async () => {
    f = delegationFixture()
    const root = started(f, await dispatch(f, 'p', 'first', 'gui'))
    const chainId = chainIdOf(f.store, root.runId)
    spendChain(f.engine, chainId, 'p', 'q')
    const admission = f.engine.chains.admit({ chainId, senderThreadId: 'p', senderRunId: root.runId, targetThreadId: 'q', kind: 'work', requestKey: 'held', payload: null })
    if (admission.status !== 'held') throw new Error('not held')
    const holdId = admission.hold.holdId
    f.engine.chains.renew(chainId)
    // Until the run is recorded, a restart finds it still held.
    expect(f.engine.chains.heldFor(chainId).map((hold) => hold.holdId)).toEqual([holdId])
    const sent = await f.engine.dispatch({ kind: 'send', starter: 'local', threadId: 'q', clientRequestId: 'held', source: 'mcp', chainHold: holdId })
    expect(sent.status).toBe('accepted')
    expect(f.engine.chains.getHold(holdId)?.status).toBe('continued')
    expect(f.engine.chains.get(chainId)?.used).toBe(1)
    // A second send of the same hold, under any key, is refused and records nothing.
    const again = await f.engine.dispatch({ kind: 'send', starter: 'local', threadId: 'q', clientRequestId: 'held-again', source: 'mcp', chainHold: holdId })
    expect(again).toMatchObject({ status: 'rejected', reason: 'hold_settled' })
    expect(f.engine.listRuns('q')).toHaveLength(1)
    expect(f.engine.chains.get(chainId)?.used).toBe(1)
  })
})

describe('the chain limits (Settings → Agents → Guardrails)', () => {
  let f: DelegationFixture | undefined
  afterEach(() => {
    f?.dispose()
    f = undefined
  })

  const send = (fx: DelegationFixture, chainId: string, key: string) =>
    fx.engine.chains.admit({ chainId, senderThreadId: 'p', senderRunId: null, targetThreadId: 'q', kind: 'work', requestKey: key, payload: null })

  it('a pause limit holds the message past it, and one set or cleared later applies to the next message', () => {
    f = delegationFixture()
    let pauseAt = 3
    f.engine.chains.useLimits(() => ({ nudgeAt: 0, pauseAt }))
    for (let i = 1; i <= 3; i += 1) expect(send(f, 'chain:paused', `m${i}`)).toMatchObject({ status: 'go', seq: i })
    const held = send(f, 'chain:paused', 'm4')
    expect(held).toMatchObject({ status: 'held', replayed: false })
    // The same request again finds its hold; one that cannot wait is refused.
    expect(send(f, 'chain:paused', 'm4')).toMatchObject({ status: 'held', replayed: true })
    expect(() => f!.engine.chains.assertOpen('chain:paused')).toThrow(/pause limit/)
    // Pausing turned off: what is held stays for the person, so later messages still wait behind it.
    pauseAt = 0
    expect(send(f, 'chain:paused', 'm5')).toMatchObject({ status: 'held' })
    // A chain with nothing held goes on at once once pausing is off.
    pauseAt = 2
    for (let i = 1; i <= 2; i += 1) send(f, 'chain:other', `o${i}`)
    expect(f.engine.chains.paused(f.engine.chains.get('chain:other')!.used)).toBe(true)
    pauseAt = 0
    expect(send(f, 'chain:other', 'o3')).toMatchObject({ status: 'go', seq: 3 })
  })
})

describe('the chain of a sender on another computer (issue #2045)', () => {
  let f: DelegationFixture | undefined
  afterEach(() => {
    f?.dispose()
    f = undefined
  })

  it('keeps no record under the sender\'s limit; past it the chain starts at its budget on the target thread, and after Continue counts here', () => {
    f = delegationFixture()
    const chains = f.engine.chains
    pauseChainsAt(f.engine)
    const chainId = 'remote:nod_mac:chain:run:far'
    const message = (key: string, over: boolean) =>
      chains.admit({ chainId, senderThreadId: 'far-thread', senderRunId: 'far-run', targetThreadId: 'here', kind: 'work', requestKey: key, payload: { key }, remote: { rootThreadId: 'here', over } })
    expect(message('under', false)).toEqual({ status: 'go', chainId, seq: 0 })
    expect(chains.get(chainId)).toBeNull()
    expect(message('past', true)).toMatchObject({ status: 'held', replayed: false })
    expect(chains.get(chainId)).toMatchObject({ rootThreadId: 'here', used: TEST_CHAIN_PAUSE })
    expect(chains.heldRoots()).toEqual(['here'])
    // Behind what it holds, under the limit or not.
    expect(message('behind', false)).toMatchObject({ status: 'held', replayed: false })
    chains.renew(chainId)
    for (const hold of chains.heldFor(chainId)) chains.settleHold(hold.holdId, 'continued')
    // Its own count past the limit no longer decides: this computer's budget does.
    expect(message('after', true)).toEqual({ status: 'go', chainId, seq: 1 })
  })
})

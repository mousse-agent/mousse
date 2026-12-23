/**
 * A person answers a question from another computer while every stream place of the connection other calls may take
 * is held (reads and subscriptions after a wake). The answer has places of its own (`appUserActionReserve`), so it
 * goes through at once, while an ordinary call over the same connection ends busy, which shows the places really are
 * full. The same answer sent again with the same `clientRequestId` (a retry after a lost reply) is answered from the
 * owner's request ledger: it is taken once. The service log says which places were full and how long the call waited.
 *
 * Both computers run in this process, with the engine's real stream accounting on both sides.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { setDiagSink } from '../../../src/mms/log/diag'
import type { EngineConnection, EngineStream } from '../../../src/mms/netEngine/session/transport'
import { engineLimits } from '../../../src/mms/netEngine/limits'
import { parseQualifiedId } from '../../../src/shared/threadRef'
import { Fabric, step, type Computer } from './harness'

describe('an answer to a question over a connection whose places are full', () => {
  const fabric = new Fabric()
  let owner: Computer, caller: Computer
  let ownerOnCaller: NodeId
  let threadId: string

  beforeAll(async () => {
    owner = await fabric.computer('owner')
    caller = await fabric.computer('caller')
    ;({ ownerOnCaller } = await fabric.pair(owner, caller))
    await fabric.settle()
    await fabric.connect(caller, ownerOnCaller)
    const node = ownerOnCaller
    const project = await step(undefined, () => caller.dispatch('projects.open', { node, path: fabric.folder() }))
    const created = await step(undefined, () =>
      caller.dispatch('threads.create', { node, name: 'Answers', projectId: (project.project ?? project).id })
    )
    threadId = (created.thread ?? created).id as string
  }, 300_000)
  afterAll(() => fabric.close(), 60_000)

  /**
   * Holds every place that is not kept for answers, with ordinary streams. Two computers that just paired both dial, so
   * more than one connection can be up, and calls use any one of them: each is filled.
   */
  function holdOrdinaryPlaces(): EngineStream[] {
    const connections = (caller.engine as unknown as { connections: Map<number, EngineConnection> }).connections
    const open = [...connections.values()].filter((candidate) => candidate.peer === ownerOnCaller && candidate.isOpen())
    expect(open).not.toEqual([])
    const held: EngineStream[] = []
    // As many as ordinary calls may take; those already open (the thread's subscription, the lists) count too, so a
    // few of these wait for a place, as a burst of reads after a wake does.
    const { appStreamsPerConnection: cap, appUserActionReserve: answers } = engineLimits()
    for (const connection of open)
      for (let i = 0; i < cap - answers; i += 1) held.push(connection.open('mousse.rpc', 'routed.projects.list'))
    return held
  }

  it('takes the answer at once, and once, while an ordinary call is told busy', async () => {
    const plain = parseQualifiedId(threadId)!.id
    const requestId = owner.mms.questions.ask(
      [{ id: 'q1', prompt: 'Go on?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] }],
      plain,
      null
    )
    const quiet = engineLimits().busyRetryMs
    // A short quiet retry keeps the test quick; the rule is the same at its default.
    engineLimits().busyRetryMs = 3_000
    const log: string[] = []
    setDiagSink((_level, line) => log.push(line))
    const held = holdOrdinaryPlaces()
    try {
      // The control: with the places full, an ordinary call gets none and says busy.
      const read = await caller.dispatch('orchestrator.pendingQuestions', { threadId }).then(
        () => 'ok',
        (error: { code?: string }) => error?.code
      )
      expect(read).toBe('rate_limited')
      expect(log.find((line) => line.startsWith('[warn:busy]'))).toContain(`appStreamsPerConnection ${engineLimits().appStreamsPerConnection}`)
      const slow = log.find((line) => line.startsWith('[remote-call]') && line.includes('orchestrator.pendingQuestions'))
      const told = JSON.parse(slow!.slice('[remote-call] '.length)) as { to: string; outcome: string; ms: number; waits: { placeHere: number } }
      expect(told).toMatchObject({ to: ownerOnCaller, outcome: 'rate_limited' })
      // Every try is counted, not only the last: nearly all of the call was this wait.
      expect(told.waits.placeHere).toBeGreaterThan(told.ms * 0.8)

      const answer = { threadId, requestId, answers: { q1: 'yes' }, clientRequestId: 'answer-1' }
      const started = Date.now()
      const first = await caller.dispatch('orchestrator.answerQuestions', answer)
      expect(first.ok).toBe(true)
      expect(Date.now() - started).toBeLessThan(engineLimits().refusedStreamWaitMs)
      // Sent again with the same key (its reply was lost): the owner answers with the first result, not "already answered".
      const again = await caller.dispatch('orchestrator.answerQuestions', answer)
      expect(again.ok).toBe(true)
      // A new key is a new answer: the owner says the question was already answered.
      const other = await caller.dispatch('orchestrator.answerQuestions', { ...answer, clientRequestId: 'answer-2', answers: { q1: 'no' } })
      expect(other).toMatchObject({ ok: false, reason: 'already_answered' })
    } finally {
      setDiagSink(null)
      for (const stream of held) stream.reset('cancelled')
      engineLimits().busyRetryMs = quiet
    }
  }, 120_000)
})

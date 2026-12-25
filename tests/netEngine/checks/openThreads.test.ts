/**
 * A person clicks through many threads of another computer, with a terminal open here and there. Each stays followed for
 * ten minutes after it was looked at, so the connection's places for what stays open run out long before the clicking
 * does. The thread looked at longest ago then gives up its place at once, and every newly opened one is live in a moment.
 *
 * Both computers run in this process with few places, so a dozen threads are more than fit.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { PROJECT_SHELL_AGENT_ID } from '../../../src/shared/types'
import { unqualifyId } from '../../../src/shared/threadRef'
import { engineLimits } from '../../../src/mms/netEngine/limits'
import { Fabric, step, type Computer } from './harness'

const THREADS = 14

describe('more threads of another computer than the connection has places for', () => {
  const fabric = new Fabric()
  const places = engineLimits().appStreamsPerConnection
  let owner: Computer, caller: Computer
  let ownerOnCaller: NodeId
  const threads: string[] = []

  beforeAll(async () => {
    owner = await fabric.computer('owner')
    caller = await fabric.computer('caller')
    let callerOnOwner: NodeId
    ;({ ownerOnCaller, callerOnOwner } = await fabric.pair(owner, caller))
    fabric.shells(owner)
    await fabric.settle()
    await fabric.connect(caller, ownerOnCaller)
    await owner.dispatch('bridge.policy', { node: callerOnOwner, terminal: true }, true)
    const node = ownerOnCaller
    const project = await step(undefined, () => caller.dispatch('projects.open', { node, path: fabric.folder() }))
    for (let i = 0; i < THREADS; i += 1) {
      const created = await caller.dispatch('threads.create', { node, name: `Thread ${i}`, projectId: (project.project ?? project).id })
      threads.push((created.thread ?? created).id as string)
    }
    engineLimits().appStreamsPerConnection = engineLimits().appCallReserve + 8
  }, 300_000)
  afterAll(async () => {
    engineLimits().appStreamsPerConnection = places
    await fabric.close()
  }, 60_000)

  it('opens every one of them, and a terminal, without waiting for a place', async () => {
    const { attached, terminals } = caller.mms.threadRouter as unknown as {
      attached: { state(): Array<{ threadId: string; attached: boolean }> }
      terminals: { state(): Array<{ ptyId: string; attached: boolean }> }
    }
    /** Well before a view that found no place is asked for again (`refusedStreamWaitMs`, then a growing wait). */
    const soon = { timeout: engineLimits().refusedStreamWaitMs, interval: 10 }
    let before: string | undefined
    for (const [index, threadId] of threads.entries()) {
      if (before) await caller.dispatch('threads.focus', { threadId: before, focused: false })
      await caller.dispatch('threads.focus', { threadId })
      await expect.poll(() => attached.state().find((row) => row.threadId === unqualifyId(threadId))?.attached, soon).toBe(true)
      if (index % 5 === 4) {
        const { ptyId } = await caller.dispatch('pty.create', { threadId, agentId: `${PROJECT_SHELL_AGENT_ID}:tab-1` })
        await expect.poll(() => terminals.state().find((row) => row.ptyId === ptyId)?.attached, soon).toBe(true)
      }
      before = threadId
    }
  }, 120_000)
})

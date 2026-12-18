import { afterEach, describe, expect, it } from 'vitest'
import { resolveSubagent } from '../../src/mms/run/delegation/subagentAddress'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

describe('addressing a subagent by title (issue #142)', () => {
  let f: DelegationFixture | undefined
  afterEach(() => {
    f?.dispose()
    f = undefined
  })

  /** Two parents, each with subagents; `titles` is what the thread store would answer. */
  const world = async () => {
    f = delegationFixture()
    const a = await f.runningRun('parent-a')
    const b = await f.runningRun('parent-b')
    const reviewer = await f.delegate(a.runId, 'a1', { title: 'API reviewer' })
    const writer = await f.delegate(a.runId, 'a2', { title: 'Docs writer' })
    const foreign = await f.delegate(b.runId, 'b1', { title: 'API reviewer' })
    const titles = new Map<string, string>([[reviewer.childThreadId, 'API reviewer'], [writer.childThreadId, 'Docs writer'], [foreign.childThreadId, 'API reviewer']])
    const sources = { delegations: f.engine.delegations, titleOf: (id: string) => titles.get(id) }
    return { sources, titles, reviewer, writer, foreign }
  }

  it('resolves by title, childThreadId and delegationId, only among the caller\'s own subagents', async () => {
    const { sources, reviewer, writer, foreign } = await world()
    expect(resolveSubagent(sources, 'parent-a', ' api  REVIEWER')).toMatchObject({ ok: true, childThreadId: reviewer.childThreadId, title: 'API reviewer' })
    expect(resolveSubagent(sources, 'parent-a', writer.childThreadId)).toMatchObject({ ok: true, childThreadId: writer.childThreadId })
    expect(resolveSubagent(sources, 'parent-a', reviewer.delegationId)).toMatchObject({ ok: true, childThreadId: reviewer.childThreadId, delegation: { delegationId: reviewer.delegationId } })
    // Another parent's subagent is not addressable, by title (same title, its own subagent), id or delegation.
    expect(resolveSubagent(sources, 'parent-b', 'API reviewer')).toMatchObject({ ok: true, childThreadId: foreign.childThreadId })
    expect(resolveSubagent(sources, 'parent-a', foreign.childThreadId)).toMatchObject({ ok: false, code: 'unknown_subagent' })
    expect(resolveSubagent(sources, 'parent-a', foreign.delegationId)).toMatchObject({ ok: false, code: 'unknown_subagent' })
  })
})

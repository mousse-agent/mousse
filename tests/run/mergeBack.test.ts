/**
 * SPEC §16.2 merge-back: only into the fork's direct parent, only after a completed fork run; a
 * newer request supersedes a pending one; the parent's next turn consumes it as a
 * `fork_delta_summary`; queueing on the parent is refused while it is pending.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CommandRejection } from '../../src/mms/run/db/RunStoreError'
import { PI, phase6Daemon, piAdapter, type Phase6Daemon } from './phase6Fixture'

describe('merge-back (SPEC §16.2)', () => {
  let home: string | undefined
  let previousHome: string | undefined
  let daemon: Phase6Daemon | undefined

  afterEach(async () => {
    await daemon?.stop().catch(() => undefined)
    daemon = undefined
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const setup = () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-merge-back-'))
    previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const pi = piAdapter((input) => `reply to ${input.prompt}`)
    const d = (daemon = phase6Daemon(home, [pi]))
    return { pi, d }
  }

  /** A parent with one completed run and a fork after it. */
  const forkOf = async (d: Phase6Daemon) => {
    const parent = d.store.createThread('Parent')
    d.orch.setThreadModelOverride(parent.id, PI)
    await d.orch.send('Design the API', false, { threadId: parent.id, clientRequestId: 'p-1' })
    const forked = await d.engine.forkThread({ sourceThreadId: parent.id, clientRequestId: `fork:${parent.id}` })
    return { parent, forkThreadId: forked.threadId }
  }

  const reason = (error: unknown) => (error instanceof CommandRejection ? error.reason : error)

  it('supersedes a pending merge-back, is consumed once by the parent\'s next turn and refuses queueing meanwhile', async () => {
    const { pi, d } = setup()
    const { parent, forkThreadId } = await forkOf(d)
    await d.orch.send('Try variant B', false, { threadId: forkThreadId, clientRequestId: 'f-1' })
    const first = await d.engine.mergeBack({ forkThreadId, clientRequestId: 'm-1' })
    await d.orch.send('Polish variant B', false, { threadId: forkThreadId, clientRequestId: 'f-2' })
    const second = await d.engine.mergeBack({ forkThreadId, clientRequestId: 'm-2' })
    expect(d.engine.transfers.get(first.transferId)!.status).toBe('superseded')
    expect(d.engine.transfers.get(second.transferId)).toMatchObject({ status: 'pending', payload: { fromOrdinal: 1, toOrdinal: 2 } })
    expect(d.engine.pendingMergeBack(parent.id)?.transferId).toBe(second.transferId)

    // Queueing on the parent is refused until the merge-back is consumed.
    const queued = await d.orch.send('Queued thought', false, { threadId: parent.id, clientRequestId: 'q-1', forceQueue: true }).catch((e) => e)
    expect(queued).toMatchObject({ code: 'merge_back_pending' })
    const actor = { kind: 'agent' as const, threadId: parent.id, runId: 'tool-run', toolCallId: 'tool-call' }
    // A run with no mode on record counts as one in Ask.
    d.store.updateThreadMeta(parent.id, { permissionMode: 'ask' })
    expect(() => d.orch.mcpToolHost().queueCommand!(parent.id, { op: 'enqueue', content: 'from a tool', mode: 'agent' }, { clientRequestId: 'tool-q-1', actor, level: 'lineage' })).toThrow(/merge-back/)
    expect(() => d.orch.assertQueueOpen(forkThreadId)).not.toThrow()

    await d.orch.send('What did the fork find?', false, { threadId: parent.id, clientRequestId: 'p-2' })
    const turn = pi.turns.at(-1)!
    expect(turn.threadId).toBe(parent.id)
    // The parent keeps its own history and receives the fork's runs 1–2 before the new message.
    expect(turn.priorHistory).toContain('Design the API')
    expect(turn.prompt.startsWith('<transfer label="merge-back (runs 1-2)">')).toBe(true)
    expect(turn.prompt).toContain('Try variant B')
    expect(turn.prompt).toContain('reply to Polish variant B')
    expect(turn.prompt.endsWith('What did the fork find?')).toBe(true)

    expect(d.engine.transfers.get(second.transferId)).toMatchObject({ status: 'consumed' })
    expect(d.engine.pendingMergeBack(parent.id)).toBeNull()
    expect(() => d.orch.assertQueueOpen(parent.id)).not.toThrow()

    // Delivered once: no second transfer is injected on the next turn, and nothing new can be merged.
    await d.orch.send('Next step', false, { threadId: parent.id, clientRequestId: 'p-3' })
    expect(pi.turns.at(-1)!.prompt).toBe('Next step')
    expect(reason(await d.engine.mergeBack({ forkThreadId, clientRequestId: 'm-3' }).catch((e) => e))).toBe('nothing_to_merge')
  })

  it('delivers all pending merge-backs from multiple forks oldest-first and does not consume them on autonomous wakes', async () => {
    const { pi, d } = setup()
    const parent = d.store.createThread('Parent')
    d.orch.setThreadModelOverride(parent.id, PI)
    await d.orch.send('Seed parent', false, { threadId: parent.id, clientRequestId: 'mp-1' })

    const forkA = await d.engine.forkThread({ sourceThreadId: parent.id, clientRequestId: 'mf-a' })
    const forkB = await d.engine.forkThread({ sourceThreadId: parent.id, clientRequestId: 'mf-b' })
    await d.orch.send('Work from fork A', false, { threadId: forkA.threadId, clientRequestId: 'mfa-1' })
    await d.orch.send('Work from fork B', false, { threadId: forkB.threadId, clientRequestId: 'mfb-1' })
    const mergeA = await d.engine.mergeBack({ forkThreadId: forkA.threadId, clientRequestId: 'mm-a' })
    const mergeB = await d.engine.mergeBack({ forkThreadId: forkB.threadId, clientRequestId: 'mm-b' })

    // Autonomous join wake (`provider-continuation`) must not claim or consume pending merge-backs.
    await d.orch.send('Autonomous wake', false, { threadId: parent.id, clientRequestId: 'mw-1', source: 'provider-continuation' })
    expect(d.engine.transfers.get(mergeA.transferId)?.status).toBe('pending')
    expect(d.engine.transfers.get(mergeB.transferId)?.status).toBe('pending')
    expect(pi.turns.at(-1)!.prompt).not.toContain('Work from fork A')

    // The next user submit turn claims and delivers both merge-backs oldest-first.
    await d.orch.send('Combine both forks', false, { threadId: parent.id, clientRequestId: 'mp-2' })
    const prompt = pi.turns.at(-1)!.prompt
    const idxA = prompt.indexOf('Work from fork A')
    const idxB = prompt.indexOf('Work from fork B')
    expect(idxA).toBeGreaterThan(-1)
    expect(idxB).toBeGreaterThan(idxA)
    expect(prompt.endsWith('Combine both forks')).toBe(true)
    expect(d.engine.transfers.get(mergeA.transferId)?.status).toBe('consumed')
    expect(d.engine.transfers.get(mergeB.transferId)?.status).toBe('consumed')
  })
})

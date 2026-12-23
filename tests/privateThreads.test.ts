/**
 * Private threads (`Thread.localOnly`, issue #672): a private thread and everything below it stay on the
 * computer that started it. The desktop app and the CLI see them; another computer (a routed call,
 * `clientType: 'bridge'`), a phone (no connection) and any other client do not, in lists, search, the
 * pushed lists stream, the phone API, activity and turn snapshots, the trash inventory and storage usage.
 */
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import type { ProtocolClientType } from '../src/mms/protocol/types'
import type { Thread, ThreadSearchResult } from '../src/shared/types'

const ids = (threads: ReadonlyArray<{ id: string }>) => threads.map((thread) => thread.id).sort()

describe('private threads', () => {
  let home: string
  let mms: MousseMainService

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-private-threads-'))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
  })

  afterEach(async () => {
    await mms.stop()
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    delete process.env.MOUSSE_HOME
  })

  /** A request as `clientType` makes it; `undefined` is a phone's backend, which has no connection. */
  const as = (clientType: ProtocolClientType | undefined) =>
    (method: string, params: Record<string, unknown> = {}) =>
      dispatchMethod(
        {
          mms,
          globalSequence: () => 0,
          ...(clientType ? { connection: { id: `c-${clientType}`, clientType } } : {})
        } as unknown as HandlerContext,
        method,
        params
      )

  /** A shared thread, a private one with a subagent, and a subagent written before children carried the flag. */
  function seed() {
    const subagentOf = (parentThreadId: string) => ({ parentThreadId, rootThreadId: parentThreadId, relationship: 'subagent' as const })
    const shared = mms.threads.createThread('Shared budget', undefined, undefined, { started: true })
    const secret = mms.threads.createThread('Secret budget', undefined, undefined, { started: true, localOnly: true })
    const child = mms.threads.createThread('Secret budget helper', undefined, undefined, { lineage: subagentOf(secret.id), localOnly: true, started: true })
    const legacyChild = mms.threads.createThread('Secret budget older helper', undefined, undefined, { lineage: subagentOf(secret.id), started: true })
    return { shared, secret, child, legacyChild }
  }

  it('is listed and searched on this computer only', async () => {
    const { shared, secret, child, legacyChild } = seed()
    const gui = (await as('gui')('threads.list')) as { threads: Thread[] }
    expect(ids(gui.threads)).toEqual(ids([shared, secret, child, legacyChild]))
    const cli = (await as('cli')('threads.list')) as { threads: Thread[] }
    expect(ids(cli.threads)).toEqual(ids([shared, secret]))
    for (const caller of ['bridge', 'test', undefined] as const) {
      const { threads } = (await as(caller)('threads.list')) as { threads: Thread[] }
      expect(ids(threads), String(caller)).toEqual([shared.id])
      const { results } = (await as(caller)('threads.search', { query: 'budget' })) as { results: ThreadSearchResult[] }
      expect(results.map((hit) => hit.threadId), String(caller)).toEqual([shared.id])
    }
    const { results } = (await as('gui')('threads.search', { query: 'budget' })) as { results: ThreadSearchResult[] }
    expect(results.map((hit) => hit.threadId).sort()).toEqual(ids([shared, secret]))
  })

  it('makes its subagents and forks private, and refuses work on other computers', async () => {
    const { shared, secret } = seed()
    // The orchestrator's own creation paths, as the Run Engine calls them.
    const orchestrator = mms.orchestrator as unknown as {
      createChildThread(request: Record<string, unknown>): { threadId: string }
      createForkThread(creation: Record<string, unknown>): { threadId: string }
      delegateRemoteTask(...args: unknown[]): Promise<{ started: boolean; code?: string }>
      listComputers(threadId: string): Promise<{ computers: unknown[]; note: string }>
    }
    const child = orchestrator.createChildThread({ parentThreadId: secret.id, parentRunId: 'run-1', clientRequestId: 'c1', prompt: 'Look', workspace: 'shared', wake: 'none' })
    expect(mms.threads.getThread(child.threadId)?.localOnly).toBe(true)
    const sharedChild = orchestrator.createChildThread({ parentThreadId: shared.id, parentRunId: 'run-2', clientRequestId: 'c2', prompt: 'Look', workspace: 'shared', wake: 'none' })
    expect(mms.threads.getThread(sharedChild.threadId)?.localOnly).toBeUndefined()
    const fork = orchestrator.createForkThread({ kind: 'fork', sourceThreadId: secret.id, sourceRunId: 'run-1' })
    // A fork is shown once its fork transaction commits (#1764), as the Run Engine then publishes it.
    mms.threads.publishPendingFork(fork.threadId)
    expect(mms.threads.getThread(fork.threadId)?.localOnly).toBe(true)
    const remote = await orchestrator.delegateRemoteTask(secret.id, 'run-1', { computer: 'Office', prompt: 'p', title: 't', workspace: 'shared' }, { toolCallId: 'call-1' }, { accessLevel: 'lineage' })
    expect(remote).toMatchObject({ started: false, code: 'private_thread' })
    expect((await orchestrator.listComputers(secret.id)).note).toMatch(/private thread/)
    const execution = mms.threads.ensureExecutionThread('private-test/workflow-agent', 'Workflow agent', undefined, { parentTaskId: secret.id }, { localOnly: true })
    expect(execution.localOnly).toBe(true)
  })
})

/**
 * Issue #469 over two real daemons linked by Bridge: an agent's remote subagent on the owner. The caller's
 * remote subagents use the router's own client, so the owner receives the routed calls a window could
 * make and applies its own limits to them. The owner's turn is stood in for (its send records a run that
 * the test ends), so no provider runs.
 */
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { RemoteSubagents } from '../../../../src/mms/orchestrator/RemoteSubagents'
import type { RemoteComputersPort } from '../../../../src/mms/protocol/remoteComputersPort'
import { cleanupAll, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked()
}, 120_000)
afterAll(cleanupAll)

const portOf = (services: typeof t.caller) => (services.orchestrator as unknown as { remoteComputers?: RemoteComputersPort }).remoteComputers
const serviceOf = (services: typeof t.caller) => (services.orchestrator as unknown as { remoteSubagents: RemoteSubagents }).remoteSubagents

describe('remote subagents over Bridge (issue #469)', () => {
  it('the owner takes the calls, narrows the mode to its limit, and the result comes back to the parent', async () => {
    const service = serviceOf(t.caller)
    service.pause()
    // The owner stands in for the far turn: its send records a run; the test ends it with a reply.
    const ownerSend = vi.spyOn(t.owner.orchestrator, 'send').mockImplementation(async (_input, _reuse, opts) => {
      const sent = await t.owner.runEngine.dispatch({ kind: 'send', threadId: opts!.threadId!, clientRequestId: opts!.clientRequestId!, source: opts!.source ?? 'gui', ...(opts!.agent ? { actor: opts!.agent } : {}) })
      if (sent.status !== 'accepted') throw new Error('not accepted')
      return { message: '', actions: [], runId: sent.runId, sequence: sent.sequence, accepted: true } as never
    })
    try {
      // A parent run on the caller with a remote task.
      const parentThread = t.caller.threads.createThread('Parent')
      const parent = await t.caller.runEngine.dispatch({ kind: 'send', threadId: parentThread.id, clientRequestId: 'parent-send', source: 'gui' })
      if (parent.status !== 'accepted') throw new Error('parent not accepted')
      t.caller.runEngine.markStarting(parent.runId)
      t.caller.runEngine.markRunning(parent.runId)
      const accepted = await t.caller.runEngine.requestDelegation({
        parentThreadId: parentThread.id,
        parentRunId: parent.runId,
        clientRequestId: 'delegation:remote-1',
        prompt: 'Run the tests there',
        workspace: 'shared',
        role: 'research',
        wake: 'always',
        title: 'Remote tester',
        remote: {
          node: t.node,
          prompt: 'Run the tests there',
          // Wider than the limit the owner set for this computer (Auto-accept edits by default).
          permissionMode: 'auto',
          worktree: false,
          projectId: null,
          instanceId: null,
          model: null,
          deadlineAt: null
        }
      })
      const launched = await service.launch(accepted.delegationId)
      expect(launched, JSON.stringify(launched)).toMatchObject({ ok: true })
      if (launched.ok !== true) return
      // The owner made the thread, recorded where it was started from, and kept to its own limit.
      const far = t.owner.threads.getThread(launched.remoteThreadId)!
      // Both computers know the agent mark, so the owner took every call as an agent's (issue #1160): the thread records
      // the agent that started it, and the task runs as an agent's message, from this computer.
      expect(far).toMatchObject({ name: 'Remote tester', startedFrom: { node: t.callerNode, agent: { thread: parentThread.id, title: 'Parent', mode: 'accept_edits', subagent: true } } })
      // A subagent is reached through its parent: on the computer it runs on it stays out of the sidebar.
      expect(far.hidden).toBe(true)
      expect(far.permissionMode).toBe('accept_edits')
      expect(far.createdByThreadId).toBeUndefined()
      expect(t.caller.runEngine.remoteSubagents.get(accepted.delegationId)!.marked).toBe(true)
      expect(ownerSend.mock.calls[0][2]).toMatchObject({
        threadId: far.id,
        source: 'mcp',
        permissionMode: 'accept_edits',
        sentFrom: { node: t.callerNode },
        agent: { threadId: parentThread.id, runId: parent.runId, remote: { node: t.callerNode, title: 'Parent', mode: 'accept_edits' } }
      })
      expect(t.caller.threads.getThread(accepted.childThreadId)!.runsOn).toMatchObject({ node: t.node, ref: t.qualified(far.id) })

      // Still running there: the task stays open and its row says it is working.
      t.owner.runEngine.markStarting(launched.remoteRunId)
      t.owner.runEngine.markRunning(launched.remoteRunId)
      await service.pass()
      expect(t.caller.runEngine.delegations.get(accepted.delegationId)!.status).toBe('running')
      expect(service.overlay(accepted.childThreadId)).toMatchObject({ online: true, activity: 'working' })
      // The task named no model, so nothing here says what it runs on until its turn there started on that computer's own.
      const shown = async () => ((await t.dispatch('subagents.list', { threadId: parentThread.id })) as { subagents: Array<{ provider: string | null; model: string | null }> }).subagents[0]
      expect(await shown()).toMatchObject({ provider: null, model: null })
      expect(t.caller.threads.getThread(accepted.childThreadId)!.modelOverride).toBeUndefined()
      t.owner.runEngine.recordExecutionBinding(launched.remoteRunId, {
        instanceId: 'codex', driver: 'codex', accountGeneration: 0, homeId: 'default', configRevision: 0, model: 'model-there', effort: 'high',
        policy: { mode: 'default', origin: 'interactive', approvals: 'ask', permissionMode: 'accept_edits' }
      })
      await service.pass()
      expect(await shown()).toMatchObject({ provider: 'codex', model: 'model-there', effort: 'high' })
      expect(t.caller.threads.getThread(accepted.childThreadId)!.modelOverride).toMatchObject({ instanceId: 'codex', llmProvider: 'codex', model: 'model-there' })

      // The run there ends with a reply: the parent's task publishes it.
      vi.spyOn(t.owner.orchestrator, 'getMessages').mockImplementation((threadId) =>
        threadId === far.id
          ? [{ id: 'm1', role: 'assistant', content: 'Everything passes there: mousse://thread/t-notes.', timestamp: new Date().toISOString() }] as never
          : []
      )
      // The reply is read from the thread's session (a real turn has one; the stand-in made none).
      t.owner.orchestrator.getOrCreateSession(far.id)
      t.owner.runEngine.markTerminal(launched.remoteRunId, 'completed')
      await service.pass()
      expect(t.caller.runEngine.delegations.get(accepted.delegationId)).toMatchObject({
        status: 'result_available',
        // Its link to a thread there opens that thread here, as in the window's transcript.
        result: { runStatus: 'completed', text: `Everything passes there: mousse://thread/${t.qualified('t-notes')}.` }
      })
      expect(t.caller.runEngine.remoteSubagents.get(accepted.delegationId)!.state).toBe('done')
      // The notice the parent reads says where the subagent really worked: on the other computer, never in the parent's
      // own folder (its task was \`shared\`) or with snapshots of this computer.
      const where = (t.caller.orchestrator as unknown as { noticeContext(): { resultReport(payload: { delegationId: string }): string | undefined } })
        .noticeContext().resultReport({ delegationId: accepted.delegationId })
      const computer = t.caller.threads.getThread(accepted.childThreadId)!.runsOn!.computerName
      expect(where).toContain(`Worked on ${computer}`)
      expect(where).not.toMatch(/your own folder|Snapshots:/)
    } finally {
      vi.restoreAllMocks()
    }
  }, 120_000)

  it('a link to a thread of this computer arrives in the task, naming this computer by an id only this one knows (#3808)', async () => {
    const service = serviceOf(t.caller)
    service.pause()
    const ownerSend = vi.spyOn(t.owner.orchestrator, 'send').mockImplementation(async (_input, _reuse, opts) => {
      const sent = await t.owner.runEngine.dispatch({ kind: 'send', threadId: opts!.threadId!, clientRequestId: opts!.clientRequestId!, source: opts!.source ?? 'gui', ...(opts!.agent ? { actor: opts!.agent } : {}) })
      if (sent.status !== 'accepted') throw new Error('not accepted')
      return { message: '', actions: [], runId: sent.runId, sequence: sent.sequence, accepted: true } as never
    })
    try {
      const parentThread = t.caller.threads.createThread('Linked parent')
      const parent = await t.caller.runEngine.dispatch({ kind: 'send', threadId: parentThread.id, clientRequestId: 'linked-parent-send', source: 'gui' })
      if (parent.status !== 'accepted') throw new Error('parent not accepted')
      t.caller.runEngine.markStarting(parent.runId)
      t.caller.runEngine.markRunning(parent.runId)
      const prompt = `Do as mousse://thread/${parentThread.id} asks`
      const accepted = await t.caller.runEngine.requestDelegation({
        parentThreadId: parentThread.id,
        parentRunId: parent.runId,
        clientRequestId: 'delegation:linked',
        prompt,
        workspace: 'shared',
        role: 'research',
        wake: 'always',
        title: 'Linked tester',
        remote: { node: t.node, prompt, permissionMode: 'accept_edits', worktree: false, projectId: null, instanceId: null, model: null, deadlineAt: null }
      })
      const launched = await service.launch(accepted.delegationId)
      expect(launched, JSON.stringify(launched)).toMatchObject({ ok: true })
      // The task arrived, its link whole and naming a computer.
      expect(ownerSend).toHaveBeenCalledOnce()
      const task = String(ownerSend.mock.calls[0]![0].content)
      expect(task).toMatch(new RegExp(`Do as mousse://thread/[^:\\s]+:${parentThread.id} asks`))
      const named = /mousse:\/\/thread\/([^:\s]+):\S+ asks/.exec(task)![1]!
      // Only this is wrong still, until #3808: the other computer gave this one an id of its own and does not know this one,
      // so the link does not open there. Then: expect([t.callerNode, t.caller.computer.id()]).toContain(named)
      expect(named).toBe(t.callerSelf)
    } finally {
      vi.restoreAllMocks()
    }
  }, 120_000)

  it('a read-only task is held read-only there, in that computer\'s project folder; an older computer refuses it before anything is made', async () => {
    const service = serviceOf(t.caller)
    service.pause()
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'remote-read-only-')))
    const project = t.owner.projects.openProject(folder)
    vi.spyOn(t.owner.orchestrator, 'send').mockImplementation(async (_input, _reuse, opts) => {
      const sent = await t.owner.runEngine.dispatch({ kind: 'send', threadId: opts!.threadId!, clientRequestId: opts!.clientRequestId!, source: opts!.source ?? 'gui', ...(opts!.agent ? { actor: opts!.agent } : {}) })
      if (sent.status !== 'accepted') throw new Error('not accepted')
      return { message: '', actions: [], runId: sent.runId, sequence: sent.sequence, accepted: true } as never
    })
    try {
      const parentThread = t.caller.threads.createThread('Read-only parent')
      const parent = await t.caller.runEngine.dispatch({ kind: 'send', threadId: parentThread.id, clientRequestId: 'read-only-parent-send', source: 'gui' })
      if (parent.status !== 'accepted') throw new Error('parent not accepted')
      t.caller.runEngine.markStarting(parent.runId)
      t.caller.runEngine.markRunning(parent.runId)
      const request = (key: string, title: string) => t.caller.runEngine.requestDelegation({
        parentThreadId: parentThread.id,
        parentRunId: parent.runId,
        clientRequestId: `delegation:${key}`,
        prompt: 'Read it there',
        workspace: 'shared',
        readOnly: true,
        wake: 'always',
        title,
        remote: { node: t.node, prompt: 'Read it there', permissionMode: 'auto', worktree: false, readOnly: true, projectId: project.id, instanceId: null, model: null, deadlineAt: null }
      })

      // A computer from before read-only subagents (threads.create version 6) would run it as an ordinary subagent.
      const port = portOf(t.caller)!
      const real = port.versions!.bind(port)
      const versions = vi.spyOn(port, 'versions').mockImplementation(async (node, signal) => ({ ...(await real(node, signal)), 'threads.create': 6 }))
      const count = t.owner.threads.listAllThreads().length
      const older = await request('read-only-old', 'Old reader')
      expect(await service.launch(older.delegationId)).toMatchObject({ ok: false, code: 'update_needed' })
      expect(t.owner.threads.listAllThreads()).toHaveLength(count)
      versions.mockRestore()

      const accepted = await request('read-only-1', 'Far reader')
      expect(t.caller.runEngine.remoteSubagents.get(accepted.delegationId)!.readOnly).toBe(true)
      const launched = await service.launch(accepted.delegationId)
      expect(launched, JSON.stringify(launched)).toMatchObject({ ok: true })
      if (launched.ok !== true) return
      const far = t.owner.threads.getThread(launched.remoteThreadId)!
      expect(far.startedFrom?.agent?.subagent).toBe(true)
      expect(far.workspaceBinding).toEqual({ policy: 'shared', access: 'read-only', sharedPath: project.path })
      // Its turns there get the read-only tools only, in the project's own folder.
      const owner = t.owner.orchestrator as unknown as { getOrCreateSession(threadId: string): { sharedWorkspace?: unknown }; restoreDelegatedWorkspace(session: unknown): void; isReadOnlyChild(threadId: string): boolean }
      const session = owner.getOrCreateSession(far.id)
      owner.restoreDelegatedWorkspace(session)
      expect(session.sharedWorkspace).toEqual({ path: project.path, parentThreadId: far.id, access: 'read-only' })
      expect(owner.isReadOnlyChild(far.id)).toBe(true)
      t.owner.runEngine.markTerminal(launched.remoteRunId, 'completed')
      await service.pass()
    } finally {
      vi.restoreAllMocks()
    }
  }, 120_000)
  it.each([
    { field: 'hidden', version: 2 },
    { field: 'subagent', version: 3 }
  ])('refuses a task before creating its thread when the owner cannot honor $field', async ({ field, version }) => {
    const service = serviceOf(t.caller)
    service.pause()
    const client = t.client()
    const realVersions = client.versions.bind(client)
    vi.spyOn(client, 'versions').mockImplementation(async (node, session) => ({
      ...(await realVersions(node, session)), 'threads.create': version
    }))
    try {
      const parentThread = t.caller.threads.createThread(`Older parent ${field}`)
      const parent = await t.caller.runEngine.dispatch({ kind: 'send', threadId: parentThread.id, clientRequestId: `older-parent-send-${field}`, source: 'gui' })
      if (parent.status !== 'accepted') throw new Error('parent not accepted')
      t.caller.runEngine.markStarting(parent.runId)
      t.caller.runEngine.markRunning(parent.runId)
      const accepted = await t.caller.runEngine.requestDelegation({
        parentThreadId: parentThread.id,
        parentRunId: parent.runId,
        clientRequestId: `delegation:remote-older-${field}`,
        prompt: 'Check it there',
        workspace: 'shared',
        role: 'research',
        wake: 'always',
        title: 'Remote checker',
        remote: { node: t.node, prompt: 'Check it there', permissionMode: 'accept_edits', worktree: false, projectId: null, instanceId: null, model: null, deadlineAt: null }
      })
      const made = () => t.owner.threads.listAllThreads().filter((thread) => thread.startedFrom?.agent?.thread === parentThread.id)
      expect(await service.launch(accepted.delegationId)).toMatchObject({ ok: false, code: 'computer_outdated' })
      expect(made()).toHaveLength(0)
    } finally {
      vi.restoreAllMocks()
    }
  }, 120_000)
})

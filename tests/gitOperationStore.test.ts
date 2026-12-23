import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { beginGitOperation, cancelGitOperation, finishGitOperation, gitOperationOwner, receiveGitOperationEvent, trackGitOperation, useGitOperationStore } from '../src/renderer/stores/gitOperationStore'
import type { GitOperationEvent } from '../src/shared/types'

const event = (patch: Partial<GitOperationEvent> & Pick<GitOperationEvent, 'phase'>): GitOperationEvent => ({
  operationId: 'op-1', kind: 'push', path: '/repo', at: 1_000, ...patch
})

describe('the operation store', () => {
  let subscribed: ((event: GitOperationEvent) => void) | null = null
  const cancelOperation = vi.fn(async (_id: string) => ({ cancelled: true }))
  beforeEach(() => {
    useGitOperationStore.setState({ operations: {}, waiting: {} })
    cancelOperation.mockClear()
    cancelOperation.mockImplementation(async () => ({ cancelled: true }))
    vi.stubGlobal('window', { mousse: { git: { onOperation: (cb: (event: GitOperationEvent) => void) => { subscribed = cb; return () => undefined }, cancelOperation } } })
  })
  afterEach(() => { vi.unstubAllGlobals() })
  const op = (path = '/repo') => useGitOperationStore.getState().operations[path]

  it('cancels by asking the daemon for this action once it can be cancelled', async () => {
    const id = beginGitOperation('/repo', 'push')
    receiveGitOperationEvent({ operationId: id, kind: 'push', path: '/repo', phase: 'started', cancellable: true, at: 1 })
    const first = cancelGitOperation('/repo')
    expect(op().cancelling).toBe(true)
    await cancelGitOperation('/repo')
    await first
    expect(cancelOperation).toHaveBeenCalledTimes(1)
    expect(cancelOperation).toHaveBeenCalledWith(id)
    receiveGitOperationEvent({ operationId: id, kind: 'push', path: '/repo', phase: 'cancelled', at: 2 })
    expect(op()).toMatchObject({ phase: 'cancelled', cancelling: false })
  })

  it('brings the Cancel button back when the daemon says the action cannot be stopped', async () => {
    const id = beginGitOperation('/repo', 'push')
    receiveGitOperationEvent({ operationId: id, kind: 'push', path: '/repo', phase: 'started', cancellable: true, at: 1 })
    cancelOperation.mockImplementationOnce(async () => ({ cancelled: false }))
    await cancelGitOperation('/repo')
    expect(op().cancelling).toBe(false)
    cancelOperation.mockImplementationOnce(async () => { throw new Error('gone') })
    await cancelGitOperation('/repo')
    expect(op().cancelling).toBe(false)
  })

  it('does not cancel a branch switch, or a pull that has begun to merge', async () => {
    beginGitOperation('/switch', 'checkout')
    await cancelGitOperation('/switch')
    const pull = beginGitOperation('/pull', 'pull')
    receiveGitOperationEvent({ operationId: pull, kind: 'pull', path: '/pull', phase: 'integrating', cancellable: false, at: 1 })
    await cancelGitOperation('/pull')
    expect(cancelOperation).not.toHaveBeenCalled()
  })

  it("names the thread to the daemon when the folder is a thread's own worktree, and only then", async () => {
    const threadId = 'nod_0123456789abcdefghjkmnpqrs:thread-1'
    const inThread = beginGitOperation('/worktree', 'push', 1, { threadId })
    expect(op('/worktree').threadId).toBe(threadId)
    await cancelGitOperation('/worktree')
    expect(cancelOperation).toHaveBeenLastCalledWith(inThread, threadId)
    let tracked = ''
    // The request never ends here: the action stays running for Cancel.
    void trackGitOperation('/tracked', 'fetch', (operationId) => { tracked = operationId; return new Promise(() => undefined) }, { threadId })
    expect(op('/tracked').threadId).toBe(threadId)
    await cancelGitOperation('/tracked')
    expect(cancelOperation).toHaveBeenLastCalledWith(tracked, threadId)
    const inProject = beginGitOperation('/repo', 'push')
    expect(op().threadId).toBeUndefined()
    await cancelGitOperation('/repo')
    expect(cancelOperation.mock.lastCall).toEqual([inProject])
  })

  it("names the project to the daemon when the folder is a project's on another computer", async () => {
    const projectId = 'nod_0123456789abcdefghjkmnpqrs:project-1'
    const id = beginGitOperation('/remote-repo', 'pull', 1, { projectId })
    expect(op('/remote-repo')).toMatchObject({ projectId })
    expect(op('/remote-repo').threadId).toBeUndefined()
    await cancelGitOperation('/remote-repo')
    expect(cancelOperation.mock.lastCall).toEqual([id, undefined, projectId])
  })

  it('takes the owner from the scope: a thread or project of another computer, nothing for this one', () => {
    const remoteThread = 'nod_0123456789abcdefghjkmnpqrs:thread-1'
    const remoteProject = 'nod_0123456789abcdefghjkmnpqrs:project-1'
    expect(gitOperationOwner({ projectId: remoteProject, workspaceThreadId: remoteThread })).toEqual({ threadId: remoteThread })
    expect(gitOperationOwner({ projectId: remoteProject, workspaceThreadId: null })).toEqual({ projectId: remoteProject })
    expect(gitOperationOwner({ projectId: 'p', workspaceThreadId: 'thread-1' })).toBeUndefined()
    expect(gitOperationOwner({ projectId: 'p', workspaceThreadId: null })).toBeUndefined()
    expect(gitOperationOwner({ projectId: null, workspaceThreadId: null })).toBeUndefined()
  })

  it('asks to cancel at once, before the first event, since the daemon registers the action first', async () => {
    const id = beginGitOperation('/repo', 'fetch')
    await cancelGitOperation('/repo')
    expect(cancelOperation).toHaveBeenCalledWith(id)
  })

  it('keeps a running action, its output and its Cancel on screen when another starts on the folder', async () => {
    const first = beginGitOperation('/repo', 'push')
    receiveGitOperationEvent({ operationId: first, kind: 'push', path: '/repo', phase: 'started', cancellable: true, at: 1 })
    receiveGitOperationEvent({ operationId: first, kind: 'push', path: '/repo', phase: 'output', lines: ['pre-push is running'], at: 2 })
    const second = beginGitOperation('/repo', 'fetch')
    expect(op()).toMatchObject({ operationId: first, lines: ['pre-push is running'], cancellable: true })
    // The second one's events find it while it waits.
    receiveGitOperationEvent({ operationId: second, kind: 'fetch', path: '/repo', phase: 'output', lines: ['from the fetch'], at: 3 })
    expect(op().operationId).toBe(first)
    expect(op().lines).toEqual(['pre-push is running'])
    // Cancel acts on the shown one.
    await cancelGitOperation('/repo')
    expect(cancelOperation).toHaveBeenCalledWith(first)
    // When the first ends, the second takes its place with what it printed meanwhile.
    finishGitOperation('/repo', first, 'done')
    expect(op()).toMatchObject({ operationId: second, lines: ['from the fetch'] })
    finishGitOperation('/repo', second, 'done')
    expect(op()).toBeUndefined()
  })
})

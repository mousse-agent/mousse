// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useActiveProjectLocation } from '../../src/renderer/hooks/useActiveProjectPath'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { NO_COMPUTERS, useComputersStore } from '../../src/renderer/lib/computers'
import type { ActiveProject } from '../../src/renderer/lib/activeProject'
import { qualifyId } from '../../src/shared/threadRef'
import type { Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PROJECT = '/work/repo'
const WORKTREE = '/home/.mousse/worktrees/threads/t1/main'
const initialStore = useAppStore.getState()
let host: HTMLDivElement
let root: Root
let worktreeReady = false
let lookups = 0
let seen: ActiveProject | null = null

function Probe() {
  seen = useActiveProjectLocation()
  return null
}

const flush = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }

beforeEach(() => {
  worktreeReady = false
  lookups = 0
  seen = null
  ;(window as unknown as { mousse: unknown }).mousse = {
    app: { getFilesRoot: async () => (worktreeReady ? WORKTREE : PROJECT), getActiveProjectPath: async () => PROJECT },
    git: {
      // The worktree is made by the first turn: until then the thread works in no folder of its own.
      heads: async () => {
        lookups++
        return { projects: {}, threads: { t1: worktreeReady ? { own: true, branch: 'mousse/t1', folder: WORKTREE } : { own: true, branch: null, generation: 0, lifecycle: 'unprovisioned' } } }
      }
    }
  }
  const thread = { id: 't1', name: 'Sync the local repository', projectId: 'p1', worktreeEnabled: true, startedAt: '2026-11-10T09:51:00.000Z', createdAt: '2026-11-10T09:51:00.000Z', updatedAt: '2026-11-10T09:51:00.000Z' } as unknown as Thread
  useAppStore.setState({ activeThreadId: 't1', profileId: 'prf', profileReady: true, projects: [{ id: 'p1', name: 'repo', path: PROJECT, createdAt: '', order: 0 }], threads: [thread], messages: [], turnStates: {} })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState(initialStore, true)
  // Each case starts with no computers listed, as a fresh window does.
  useComputersStore.setState(NO_COMPUTERS)
})

it('uses the owning computer’s workspace lookup for a remote thread', async () => {
  const node = 'nod_0123456789abcdefghjkmnpqrs'
  const threadId = qualifyId(node, 't1')
  const projectId = qualifyId(node, 'p1')
  const thread = useAppStore.getState().threads[0]!
  useAppStore.setState({ activeThreadId: threadId, threads: [{ ...thread, id: threadId, projectId, node }] })

  const getActiveProjectPath = vi.fn(async () => PROJECT)
  const getStatus = vi.fn(async () => ({ metadata: { lifecycle: 'ready' }, execution: { projectPath: WORKTREE, lifecycle: 'ready', generation: 4 } }))
  const heads = vi.fn()
  // The window reads the computers too; none are listed here.
  const platformRequest = { request: async () => { throw new Error('Net is off') } }
  ;(window as unknown as { mousse: unknown }).mousse = { app: { getActiveProjectPath }, workspace: { getStatus }, git: { heads }, platformRequest }
  act(() => root.render(createElement(Probe)))
  await flush()
  expect(getStatus).toHaveBeenCalledWith(threadId, false)
  expect(seen).toMatchObject({ path: WORKTREE, workspaceThreadId: threadId, workspaceGeneration: 4 })
  expect(heads).not.toHaveBeenCalled()
  expect(getActiveProjectPath).not.toHaveBeenCalled()
})

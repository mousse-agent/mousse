import { describe, expect, it } from 'vitest'
import { composerCreatesThread } from '../../src/renderer/lib/createComposerThread'
import { composerWorkspaceFor, workspaceWithExpiry, workspaceWithIncognito, workspaceWithProject, type ComposerWorkspace } from '../../src/renderer/lib/newThread'
import type { NodeId } from '../../src/shared/net'

describe('Incognito in the new chat draft (issue #3164)', () => {
  // The drafts a person can turn Incognito on from: each stays as it was, since the new chat with Incognito on is kept
  // apart under its own key (`showIncognitoDraft`), and shows again when Incognito is turned off.
  const drafts: Array<[string, ComposerWorkspace]> = [
    ['a project with a worktree from another branch', { projectId: 'p1', worktreeEnabled: true, baseBranch: 'feat/x', worktreePicked: true }],
    ['another computer', { projectId: 'theirs', worktreeEnabled: true, node: 'nod_mac' as NodeId, localProjectId: 'p1' }],
    ['an expiry picked by hand', { projectId: 'p1', worktreeEnabled: false, expiryMs: 3_600_000, expiryStopsRun: true }],
    ['no project', { worktreeEnabled: false }]
  ]

  it.each(drafts)('turns on with no project, computer, worktree, branch or expiry, from %s, which stays as it was', (_name, draft) => {
    const before = structuredClone(draft)
    const on = workspaceWithIncognito(draft, true)
    expect(on).toMatchObject({ incognito: true, localOnly: true, worktreeEnabled: false })
    expect(on.incognitoDraft).toMatch(/^incognito-draft-[0-9a-f-]{36}$/)
    for (const key of ['projectId', 'node', 'baseBranch', 'expiryMs', 'expiryStopsRun', 'worktreePicked'] as const) expect(on[key]).toBeUndefined()
    expect(draft).toEqual(before)
  })

  it('keeps the model and mode picked for the chat, and gives every new chat with Incognito on a key of its own', () => {
    const model = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }
    const on = workspaceWithIncognito({ projectId: 'p1', worktreeEnabled: false, permissionMode: 'full', model }, true)
    expect(on).toMatchObject({ permissionMode: 'full', model })
    expect(workspaceWithIncognito({ worktreeEnabled: false }, true).incognitoDraft).not.toBe(on.incognitoDraft)
  })

  it('makes a new thread on send: an empty thread or a private one is never used for it', () => {
    const on = workspaceWithIncognito({ worktreeEnabled: false }, true)
    expect(composerCreatesThread({ projectId: undefined }, on)).toBe(true)
    expect(composerCreatesThread({ projectId: undefined, localOnly: true }, on)).toBe(true)
    expect(composerCreatesThread({ projectId: undefined, localOnly: true, incognito: true }, on)).toBe(false)
  })

  it('reads a started incognito chat as incognito', () => {
    expect(composerWorkspaceFor(undefined, { localOnly: true, incognito: true }, [])).toMatchObject({ incognito: true, localOnly: true })
  })
})

describe('Private threads made before Incognito (issue #672)', () => {
  it('reads an empty private thread as a private draft', () => {
    expect(composerWorkspaceFor(undefined, { projectId: 'here', localOnly: true }, [{ id: 'here', newThread: { worktreeEnabled: false } }])).toEqual({ projectId: 'here', worktreeEnabled: false, localOnly: true })
  })
})

describe('expiry in the new chat draft (issue #672)', () => {
  it('is picked by hand and taken away again', () => {
    const picked = workspaceWithExpiry({ projectId: 'here', worktreeEnabled: false }, 3_600_000, true)
    expect(picked).toEqual({ projectId: 'here', worktreeEnabled: false, expiryMs: 3_600_000, expiryStopsRun: true })
    expect(workspaceWithExpiry(picked, null, false)).toEqual({ projectId: 'here', worktreeEnabled: false })
  })
})

describe('picking a project in the new chat toolbar (issue #672)', () => {
  it("keeps the expiry, and takes the picked project's remembered checkout, only with a project", () => {
    const draft = { projectId: 'a', worktreeEnabled: true, expiryMs: 3_600_000, expiryStopsRun: true }
    const projects = [{ id: 'a' }, { id: 'b' }, { id: 'c', newThread: { worktreeEnabled: false } }]
    expect(workspaceWithProject(draft, 'b', projects)).toEqual({ ...draft, projectId: 'b' })
    expect(workspaceWithProject(draft, 'c', projects)).toEqual({ ...draft, projectId: 'c', worktreeEnabled: false })
    expect(workspaceWithProject({ ...draft, projectId: 'c', worktreeEnabled: false }, 'b', projects)).toEqual({ ...draft, projectId: 'b', worktreeEnabled: true })
    expect(workspaceWithProject(draft, undefined, projects)).toEqual({ ...draft, projectId: undefined, worktreeEnabled: false })
  })
})

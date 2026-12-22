import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveRepositoryIdentityAsync } from '../src/mms/git/RepositoryIdentity'
import { nameUsageProjects, projectRepositoryKeys, usageProjectNamer } from '../src/mms/usageHistory/usageProjects'
import { repositoryFolderName, threadFolderName } from '../src/mms/worktree/worktreeLayout'
import type { Project } from '../src/shared/types'
import type { UsageHistoryResponse } from '../src/shared/usageHistory'

const project = (id: string, name: string, path: string): Project => ({ id, name, path, createdAt: '', order: 0 } as Project)
const projects = [project('prj_web', 'Web', '/code/web'), project('prj_api', 'API', '/code/api')]
const row = (name: string, costUsd: number) => ({ name, tokens: costUsd * 1000, costUsd, sessions: 1 })
const session = (id: string, folder: string) => ({ agent: 'claude-code' as const, session: id, model: 'm', project: folder, tokens: 1, costUsd: 1, firstAt: 0, lastAt: 0 })

const webKey = 'ab'.repeat(16)
const keys = new Map([[webKey, 'Web']])
const folderRow = (id: string, cwd: string, costUsd: number) => ({ agent: 'claude-code' as const, session: id, cwd, tokens: costUsd * 1000, costUsd })

const history = {
  projects: [],
  localProjectSessions: [
    folderRow('s3', '/code/web', 5),
    // A worktree of the Web project in Mousse's own folder, and a folder inside the project: both count as Web.
    folderRow('t1', `/home/me/.mousse/repositories/${webKey}/worktrees/threads/t1/main`, 3),
    folderRow('t2', '/code/web/packages/ui', 1),
    folderRow('b1', '/home/me/.mousse/profiles/prf_1/bots/files/bot-1', 2),
    folderRow('b2', '/home/me/.mousse/profiles/prf_1/bots/files/bot-2', 2),
    folderRow('s2', '/tmp/scratch', 0.5),
    folderRow('t3', '', 0.25),
    // A thread with no project.
    folderRow('n1', `/home/me/.mousse/profiles/prf_1/providers/codex/workspaces/${'cd'.repeat(32)}`, 0.1)
  ],
  topSessions: [session('s1', '/code/api/src'), session('s2', '/tmp/scratch'), session('s3', '/code/web')]
} as unknown as UsageHistoryResponse

describe('usage by project', () => {
  it('adds a project\'s folders and worktrees under its name, and bot folders under Bots', () => {
    const named = nameUsageProjects(history, projects, keys, () => new Map(), () => undefined)
    expect(named.projects.map((entry) => [entry.name, entry.costUsd, entry.sessions])).toEqual([
      ['Web', 9, 3], ['Bots', 4, 2], ['scratch', 0.5, 1], ['Unknown folder', 0.25, 1], ['No project', 0.1, 1]
    ])
    expect(named.localProjectSessions).toBeUndefined()
  })

  it('counts a linked session for its thread\'s project and names it after the thread', () => {
    const threads = new Map([['s1', 'thr_1'], ['s2', 'thr_web'], ['s3', 'thr_other_profile']])
    const own: Record<string, { name: string; projectId?: string }> = { thr_1: { name: 'Fix login' }, thr_web: { name: 'API work', projectId: 'prj_api' } }
    const named = nameUsageProjects(history, projects, keys, () => threads, (id) => own[id])
    expect(named.topSessions.map((entry) => [entry.title, entry.project, entry.threadId])).toEqual([
      ['Fix login', 'API', 'thr_1'], ['API work', 'API', 'thr_web'], [undefined, 'Web', undefined]
    ])
    expect(named.projects.find((entry) => entry.name === 'API')).toMatchObject({ costUsd: 0.5 })
    // Without the run records, the sessions are listed unlinked.
    const unlinked = nameUsageProjects(history, projects, keys, () => { throw new Error('closed') }, (id) => own[id])
    expect(unlinked.topSessions.every((entry) => !entry.threadId)).toBe(true)
  })

  it('knows a project\'s worktree folders by the names Mousse gives them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mousse-usage-repo-'))
    try {
      const path = join(root, 'web')
      mkdirSync(path)
      execFileSync('git', ['init', '-q', path])
      const { key } = await resolveRepositoryIdentityAsync(path)
      const own = [project('prj_web', 'Web', path)]
      const nameOf = usageProjectNamer(own, await projectRepositoryKeys(own))
      expect(nameOf(join(root, 'worktrees', repositoryFolderName('Web', key), threadFolderName(undefined, '186cefa1-d4e9')))).toBe('Web')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { Project, Thread } from '../../shared/types'
import type { UsageHistoryResponse, UsageProjectRow } from '../../shared/usageHistory'
import { repositoryKeyOf } from '../git/RepositoryIdentity'
import { SHORT_KEY_LENGTH, worktreeRegistrationOf } from '../worktree/worktreeLayout'

const norm = (path: string) => {
  const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed
}

/**
 * Each project's repository key with the project's name. Worktree folders are named by that key. Read from the files
 * alone; a main checkout wins over a linked worktree of the same repository.
 */
export async function projectRepositoryKeys(projects: readonly Project[]): Promise<Map<string, string>> {
  const found = await Promise.all(projects.map(async (project) => {
    try {
      const dotGit = join(project.path, '.git')
      if ((await lstat(dotGit)).isDirectory()) return { key: repositoryKeyOf(await realpath(dotGit)), name: project.name, main: true }
      const linked = await worktreeRegistrationOf(project.path)
      return 'repositoryId' in linked ? { key: linked.repositoryId, name: project.name, main: false } : undefined
    } catch {
      return undefined
    }
  }))
  const keys = new Map<string, string>()
  for (const entry of found.sort((a, b) => Number(a?.main ?? false) - Number(b?.main ?? false))) if (entry) keys.set(entry.key, entry.name)
  return keys
}

/**
 * The project a folder belongs to: a Mousse worktree's own project, else No project for a standalone thread's
 * folder, else the project whose folder holds it, else Bots for a bot's folder, else the folder's own name. A worktree is under `repositories/<repository key>/` in Mousse's own
 * folder, and under `<name>-<start of the key>/` in a chosen one.
 */
export function usageProjectNamer(projects: readonly Project[], repositoryKeys: ReadonlyMap<string, string> = new Map()): (cwd: string) => string {
  const worktrees = [...repositoryKeys].map(([key, name]) => ({ pattern: new RegExp(`/repositories/${key}/|/[^/]+-${key.slice(0, SHORT_KEY_LENGTH)}/`), name }))
  const byPath = projects.map((project) => ({ path: norm(project.path), name: project.name })).sort((a, b) => b.path.length - a.path.length)
  return (cwd) => {
    if (!cwd) return 'Unknown folder'
    const path = norm(cwd)
    const own = worktrees.find((entry) => entry.pattern.test(`${path}/`))
    if (own) return own.name
    // A thread with no project runs in a folder named by a hash of its id (`threadWorkspaceFolder`).
    if (/\/(providers|harness)\/[^/]+\/workspaces\/[0-9a-f]{64}\//.test(`${path}/`)) return 'No project'
    const holder = byPath.find((entry) => path === entry.path || path.startsWith(`${entry.path}/`))
    if (holder) return holder.name
    // A bot works in its own folder under the profile: all of them count as one.
    if (/\/\.mousse\/profiles\/[^/]+\/bots\//.test(`${path}/`)) return 'Bots'
    return cwd.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || cwd
  }
}

/**
 * Gives this computer's history its project names, and each priciest session its thread where Mousse ran it. A
 * linked session counts for its thread's project; any other for its folder's.
 */
export function nameUsageProjects(
  history: UsageHistoryResponse,
  projects: readonly Project[],
  repositoryKeys: ReadonlyMap<string, string>,
  threadsFor: (sessionIds: string[]) => Map<string, string>,
  /** The thread, or undefined when there is no such thread here (a run of another profile shares the database). */
  threadOf: (threadId: string) => Pick<Thread, 'name' | 'projectId'> | undefined
): UsageHistoryResponse {
  const { localProjectSessions = [], ...publicHistory } = history
  const nameOf = usageProjectNamer(projects, repositoryKeys)
  const projectNames = new Map(projects.map((project) => [project.id, project.name]))
  let threads = new Map<string, string>()
  try {
    threads = threadsFor([...new Set([...history.topSessions, ...localProjectSessions].map((row) => row.session))])
  } catch {
    // Without the run records the sessions are listed unlinked.
  }
  const looked = new Map<string, Pick<Thread, 'name' | 'projectId'> | undefined>()
  const linked = (session: string) => {
    const threadId = threads.get(session)
    if (!threadId) return undefined
    if (!looked.has(threadId)) {
      try {
        looked.set(threadId, threadOf(threadId))
      } catch {
        looked.set(threadId, undefined)
      }
    }
    const thread = looked.get(threadId)
    return thread ? { threadId, thread } : undefined
  }
  const projectNameFor = (session: string, cwd: string) => {
    const projectId = linked(session)?.thread.projectId
    return (projectId ? projectNames.get(projectId) : undefined) ?? nameOf(cwd)
  }
  const named = new Map<string, UsageProjectRow & { sessionSet: Set<string> }>()
  for (const row of localProjectSessions) {
    const name = projectNameFor(row.session, row.cwd)
    const total = named.get(name) ?? { name, tokens: 0, costUsd: 0, sessions: 0, sessionSet: new Set<string>() }
    total.tokens += row.tokens
    total.costUsd += row.costUsd
    total.sessionSet.add(`${row.agent}\u0000${row.session}`)
    named.set(name, total)
  }
  return {
    ...publicHistory,
    projects: [...named.values()].map(({ sessionSet, ...row }) => ({ ...row, costUsd: Math.round(row.costUsd * 1e4) / 1e4, sessions: sessionSet.size }))
      .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens),
    topSessions: history.topSessions.map((row) => {
      const link = linked(row.session)
      return { ...row, project: projectNameFor(row.session, row.project), ...(link ? { threadId: link.threadId, title: link.thread.name } : {}) }
    })
  }
}

import { createHash } from 'node:crypto'
import type { Project } from '../../shared/types'
import { normalizeRemote } from '../bridge/dispatch/repository'
import { readProjectRemotes, type GitRemotes } from './projectSource'

/** Only a remote network repository can identify a checkout across computers. Never send the URL itself. */
export function originFingerprint(remote: string): string | undefined {
  const drive = /^[a-z]:[\\/]/i.test(remote)
  const network = /^(?:(?:https?|ssh|git):\/\/|(?:[^/@:\\]+@)?[^/:\\]+:[^\\])/i.test(remote)
  if (drive || !network) return undefined
  try {
    const normalized = normalizeRemote(remote)
    if (normalized.startsWith('file:') || normalized.startsWith('/')) return undefined
    const key = normalized.replace(/^(?:www\.)?github\.com\//i, 'github.com/')
    return `origin_${createHash('sha256').update(key.startsWith('github.com/') ? key.toLowerCase() : key).digest('hex')}`
  } catch {
    return undefined
  }
}

type Origin = NonNullable<Project['repositoryOrigin']> | null
type Entry = { path: string; at: number; origin?: Origin; pending?: Promise<void> }
const origins = new WeakMap<Project, Entry>()
const REFRESH_MS = 60_000

export function cachedProjectOrigin(project: Project): Origin | undefined {
  const entry = origins.get(project)
  return entry?.path === project.path ? entry.origin : undefined
}

export function withProjectOrigin(project: Project): Project {
  const repositoryOrigin = cachedProjectOrigin(project)
  if (repositoryOrigin !== undefined) return { ...project, repositoryOrigin }
  if (project.repositoryOrigin === undefined) return project
  const { repositoryOrigin: _stale, ...rest } = project
  return rest
}

export async function refreshProjectOrigin(project: Project, remotes?: Promise<GitRemotes>): Promise<void> {
  const path = project.path
  let entry = origins.get(project)
  if (!entry || entry.path !== path) origins.set(project, (entry = { path, at: -Infinity }))
  if (!remotes && entry.pending) return entry.pending
  if (!remotes && Date.now() - entry.at < REFRESH_MS) return
  const target = entry
  const pending = (remotes ?? readProjectRemotes(path)).then((found) => {
    const origin = found.get('origin')
    // A newer read of this checkout, or a changed folder, owns the result now.
    if (target.pending === pending) target.origin = origin ? originFingerprint(origin) ?? null : null
  }, () => {
    // A temporary Git failure leaves the last usable answer intact.
  }).finally(() => {
    if (target.pending !== pending) return
    target.at = Date.now()
    target.pending = undefined
  })
  target.pending = pending
  return pending
}

/** Share reads between list readers and keep a large project list from spawning Git for every checkout at once. */
export async function refreshProjectOrigins(projects: readonly Project[]): Promise<void> {
  for (let at = 0; at < projects.length; at += 4)
    await Promise.all(projects.slice(at, at + 4).map((project) => refreshProjectOrigin(project)))
}

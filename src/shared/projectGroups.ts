import type { Project } from './types'
import { parseQualifiedId } from './threadRef'

export type GroupableProject = Pick<Project, 'id' | 'node' | 'sameAs' | 'repositoryOrigin' | 'checkoutOf'>

export function projectOriginOf(value: unknown): string | null | undefined {
  if (value === null) return null
  return typeof value === 'string' && /^origin_[a-f0-9]{64}$/.test(value) ? value : undefined
}

/** A group keeps a project id. Prefer a checkout here, then the first checkout in list order. */
export function projectGroupIds(projects: readonly GroupableProject[]): Map<string, string> {
  const own = new Map(projects.filter((project) => !project.node).map((project) => [project.id, project]))
  const byOrigin = new Map<string, GroupableProject>()
  for (const project of projects) {
    const origin = projectOriginOf(project.repositoryOrigin)
    if (!origin) continue
    const first = byOrigin.get(origin)
    if (!first || (first.node && !project.node)) byOrigin.set(origin, project)
  }
  // An offline list can have a confirmed match from before this computer was able to read its origin.
  const remembered = new Map<string, string | null>()
  for (const project of projects) {
    const origin = projectOriginOf(project.repositoryOrigin)
    const anchor = project.node && project.sameAs ? own.get(project.sameAs) : undefined
    if (!origin || !anchor || projectOriginOf(anchor.repositoryOrigin) !== undefined) continue
    const earlier = remembered.get(anchor.id)
    remembered.set(anchor.id, earlier === undefined || earlier === origin ? origin : null)
  }
  for (const [id, origin] of remembered) {
    if (origin && byOrigin.get(origin)?.node) byOrigin.set(origin, own.get(id)!)
  }
  const groupOf = new Map<string, string>()
  for (const project of projects) {
    const origin = projectOriginOf(project.repositoryOrigin)
    const legacyMatch = project.node && origin === undefined && project.sameAs ? own.get(project.sameAs) : undefined
    const anchor = legacyMatch ?? project
    const direct = projectOriginOf(anchor.repositoryOrigin)
    const anchorOrigin = direct === undefined ? remembered.get(anchor.id) : direct
    groupOf.set(project.id, (anchorOrigin && byOrigin.get(anchorOrigin)?.id) || anchor.id)
  }
  if (!projects.some((project) => project.checkoutOf)) return groupOf

  // A deliberate link can join different repositories or folders without Git. Preserve inferred matches to
  // those folders as well, while keeping every checkout's id available for thread creation.
  const anchors = new Map<string, string>()
  const joined = new Map<string, string>()
  const root = (id: string) => {
    while (joined.has(id)) id = joined.get(id)!
    return id
  }
  for (const project of projects) {
    const key = project.checkoutOf ?? parseQualifiedId(project.id)?.id ?? project.id
    const group = root(groupOf.get(project.id)!)
    const anchor = anchors.get(key)
    if (anchor === undefined) anchors.set(key, group)
    else if (root(anchor) !== group) joined.set(group, root(anchor))
  }
  const representative = new Map<string, GroupableProject>()
  const candidates = new Set(groupOf.values())
  for (const project of projects) {
    if (!candidates.has(project.id)) continue
    const key = root(project.id)
    const first = representative.get(key)
    if (!first || (first.node && !project.node)) representative.set(key, project)
  }
  for (const [id, group] of groupOf) groupOf.set(id, representative.get(root(group))!.id)
  return groupOf
}

/**
 * A project list with the origin already known for the rows that come without one: a service that just
 * started lists its projects before it has read their repositories, and the groups must not come apart until it has.
 */
export function withHeldOrigins(incoming: Project[], held: readonly Project[] = []): Project[] {
  const byId = new Map(held.map((project) => [project.id, project]))
  return incoming.map((project) => {
    const known = byId.get(project.id)
    return known && known.path === project.path && project.repositoryOrigin === undefined && known.repositoryOrigin !== undefined
      ? { ...project, repositoryOrigin: known.repositoryOrigin }
      : project
  })
}

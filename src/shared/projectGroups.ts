import type { Project } from './types'

export type GroupableProject = Pick<Project, 'id' | 'node' | 'sameAs' | 'repositoryOrigin'>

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
  return groupOf
}

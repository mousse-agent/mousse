import type { Project, Thread } from '../../shared/types'
import { projectGroupIds, projectOriginOf, type GroupableProject as Groupable } from '../../shared/projectGroups'
import { isThreadStarted } from '../../shared/threadTitle'
import { cannotStartIn } from './cannotRun'

/**
 * The checkouts of one repository, as the sidebar lists them. Older computers can still supply `sameAs`.
 */
export interface ProjectGroup<P extends Groupable = Project> {
  /** Names the group: this computer's project when it has one, else the other computer's own id. */
  id: string
  /** The project that names the group and that its menu acts on: this computer's when there is one. */
  project: P
  /** Every project in the group, this computer's first, then the others in list order. */
  members: P[]
}

export interface ProjectGroups<P extends Groupable = Project> {
  /** In the order of the project list: each group sits where its main project sits. */
  groups: ProjectGroup<P>[]
  /** The id of the group a project is in, by the project's own id. */
  groupOf: ReadonlyMap<string, string>
}

export function groupProjects<P extends Groupable>(projects: readonly P[]): ProjectGroups<P> {
  const members = new Map<string, P[]>()
  const groupOf = projectGroupIds(projects)
  for (const project of projects) {
    const key = groupOf.get(project.id)!
    const list = members.get(key) ?? []
    list.push(project)
    members.set(key, list)
  }
  const groups: ProjectGroup<P>[] = []
  for (const [id, list] of members) {
    // This computer's project first; the others keep the order they were listed in.
    const ordered = [list.find((project) => project.id === id)!, ...list.filter((project) => !project.node && project.id !== id), ...list.filter((project) => project.node && project.id !== id)]
    groups.push({ id, project: ordered[0]!, members: ordered })
  }
  const position = new Map(projects.map((project, index) => [project.id, index]))
  groups.sort((a, b) => position.get(a.project.id)! - position.get(b.project.id)!)
  return { groups, groupOf }
}

/** No computer of the group has its folder any more (deleted, or on a drive that is not connected). */
export function groupFolderMissing(group: ProjectGroup | undefined): boolean {
  return Boolean(group?.members.length) && group!.members.every((member) => member.folderMissing)
}

/** Use the checkout of the last chat started by the user, including archived chats. */
export function newThreadCheckout(group: ProjectGroup, threads: readonly Thread[]): Project | undefined {
  const available = group.members.filter((project) => !cannotStartIn(project))
  if (available.length < 2) return available[0]
  const byId = new Map(available.map((project) => [project.id, project]))
  let preferred: Project | undefined
  let newest = ''
  for (const thread of threads) {
    if (!thread.projectId || thread.localOnly || thread.lineage || thread.createdByThreadId ||
      thread.startedByBot || thread.scheduledJobId || !isThreadStarted(thread)) continue
    const project = byId.get(thread.projectId)
    const started = thread.startedAt ?? thread.createdAt
    if (project && (!preferred || started > newest)) {
      preferred = project
      newest = started
    }
  }
  return preferred ?? available[0]
}

/** A clone reply can fill in the origin of an earlier row for the same checkout. */
export function withProjectReplyOrigin(row: Project, reply: Pick<Project, 'path' | 'repositoryOrigin'>): Project {
  const known = projectOriginOf(row.repositoryOrigin)
  const origin = projectOriginOf(reply.repositoryOrigin)
  return row.path === reply.path && !known && origin !== undefined && known !== origin
    ? { ...row, repositoryOrigin: origin }
    : row
}

/** The computers other than this one that hold a project of the group, in the order their projects were listed. */
export function groupComputers(group: Pick<ProjectGroup<Groupable>, 'members'>): string[] {
  const nodes: string[] = []
  for (const member of group.members) if (member.node && !nodes.includes(member.node)) nodes.push(member.node)
  return nodes
}

/** Whether a group's projects are on more than one computer, this one counting when it holds one of them. */
export function groupOnSeveralComputers(group: Pick<ProjectGroup<Groupable>, 'members'>): boolean {
  return new Set(group.members.map((member) => member.node ?? '')).size > 1
}

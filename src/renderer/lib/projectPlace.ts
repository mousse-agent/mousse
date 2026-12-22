import type { NodeId } from '../../shared/net'
import type { Project, Thread } from '../../shared/types'
import { HERE } from './addToMachine'
import { workspaceWithProject, type ComposerWorkspace, type ProjectChoices } from './newThread'
import { newThreadCheckout, type ProjectGroup } from './projectGroups'

/**
 * Where a new thread in a project runs, the one rule of every project picker: the computer already picked while it has
 * a checkout that can run, else the checkout the sidebar would use (`newThreadCheckout`: the one last used, then this
 * computer's, then any). A private thread runs on this computer only. None while no computer that has it can run it.
 */
export function newThreadPlace(
  group: ProjectGroup,
  threads: readonly Thread[],
  picked: Pick<ComposerWorkspace, 'node' | 'localOnly'>
): Project | undefined {
  const node = picked.localOnly ? undefined : picked.node
  return newThreadCheckout({ ...group, members: group.members.filter((project) => project.node === node) }, threads)
    ?? (picked.localOnly ? undefined : newThreadCheckout(group, threads))
}

/** Why no thread can start in a project now, when none of its computers can run it. */
export function groupUnavailable(group: Pick<ProjectGroup, 'members'>): 'Offline' | 'Not shared' | undefined {
  if (group.members.some((project) => !project.offline && !project.notShared)) return undefined
  return group.members.some((project) => project.offline) ? 'Offline' : 'Not shared'
}

/**
 * The draft after picking a project in the toolbar, at the checkout it runs in (`newThreadPlace`). When that moves the
 * chat off a computer that does not have the project, that computer is remembered (`wantedNode`).
 */
export function workspaceInProject(
  workspace: ComposerWorkspace,
  group: ProjectGroup,
  place: Project,
  projects: ProjectChoices
): ComposerWorkspace {
  const wanted = workspace.wantedNode ?? workspace.node ?? HERE
  const { node: _node, ...rest } = workspaceWithProject(workspace, place.id, projects)
  const local = group.members.find((project) => !project.node)
  return {
    ...rest,
    ...(place.node ? { node: place.node as NodeId, ...(local ? { localProjectId: local.id } : {}) } : {}),
    ...(group.members.some((project) => (project.node ?? HERE) === wanted) ? {} : { wantedNode: wanted })
  }
}

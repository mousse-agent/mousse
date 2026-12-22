import type { NodeId } from '../../shared/net'
import type { Project, Thread } from '../../shared/types'
import { HERE } from './addToMachine'
import { workspaceWithProject, type ComposerWorkspace, type ProjectChoices } from './newThread'
import { newThreadCheckout, type ProjectGroup } from './projectGroups'

/** The computer the person picked for the chat, also while a project that is not on it has the chat run elsewhere. */
export function pickedComputer(workspace: Pick<ComposerWorkspace, 'node' | 'wantedNode' | 'localOnly'>): NodeId | undefined {
  if (workspace.localOnly) return undefined
  return workspace.wantedNode === undefined ? workspace.node : (workspace.wantedNode || undefined) as NodeId | undefined
}

/**
 * Where a new thread in a project runs, the one rule of every project picker: the computer the person picked while it
 * has a checkout that can run, else the one the chat was moved to, else the checkout the sidebar would use
 * (`newThreadCheckout`: the one last used, then this computer's, then any). A private thread runs on this computer
 * only. None while no computer that has it can run it.
 */
export function newThreadPlace(
  group: ProjectGroup,
  threads: readonly Thread[],
  picked: Pick<ComposerWorkspace, 'node' | 'wantedNode' | 'localOnly'>
): Project | undefined {
  const on = (node: string | undefined) => newThreadCheckout({ ...group, members: group.members.filter((project) => project.node === node) }, threads)
  const first = on(pickedComputer(picked))
  return first || picked.localOnly ? first : on(picked.node) ?? newThreadCheckout(group, threads)
}

/** Why no thread can start in a project now, when none of its computers can run it. */
export function groupUnavailable(group: Pick<ProjectGroup, 'members'>): 'Offline' | 'Not shared' | undefined {
  if (group.members.some((project) => !project.offline && !project.notShared)) return undefined
  return group.members.some((project) => project.offline) ? 'Offline' : 'Not shared'
}

/**
 * The draft after picking a project in the toolbar, at the checkout it runs in (`newThreadPlace`). While that is not on
 * the computer the person picked, that computer is remembered (`wantedNode`), so a project it has goes back to it.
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
    ...((place.node ?? HERE) === wanted ? {} : { wantedNode: wanted })
  }
}

/** The draft after picking No project: any computer can run it, so it goes back to the one the person picked. */
export function workspaceWithoutProject(workspace: ComposerWorkspace, projects: ProjectChoices): ComposerWorkspace {
  const { node: _node, ...rest } = workspaceWithProject(workspace, undefined, projects)
  const node = pickedComputer(workspace)
  return node ? { ...rest, node } : rest
}

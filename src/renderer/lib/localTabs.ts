import { projectGroupIds, type GroupableProject } from '../../shared/projectGroups'
import { isQualifiedId } from '../../shared/threadRef'
import type { BrowserTabState, Project, ProjectTerminalTab } from '../../shared/types'

/**
 * The thread a terminal tab's calls name (`pty.write`, `pty.kill`, ...): its own thread, or none for a shell on this
 * computer, which belongs to no thread even when it is shown in a thread of another computer.
 */
export function terminalRoute(tab: Pick<ProjectTerminalTab, 'ownerThreadId' | 'local'>): string | undefined {
  return tab.local ? undefined : tab.ownerThreadId ?? undefined
}

/** Whether a terminal tab's shell runs on another computer: its thread's, unless it was opened as this computer's. */
export function terminalRunsElsewhere(tab: Pick<ProjectTerminalTab, 'ownerThreadId' | 'local'>): boolean {
  return !tab.local && Boolean(tab.ownerThreadId && isQualifiedId(tab.ownerThreadId))
}

/**
 * A browser tab that no agent is offered (`AttachedBrowserHost.registerTab` is never called for it): one opened as this
 * computer's in a thread of another computer, and any older tab of such a thread, which always browsed here. Leaving it
 * unregistered is what keeps it private: a tab registered with no thread would be free for any agent here to take.
 */
export function isPrivateBrowserTab(tab: Pick<BrowserTabState, 'ownerThreadId' | 'local'>): boolean {
  return tab.local === true || Boolean(tab.ownerThreadId && isQualifiedId(tab.ownerThreadId))
}

/**
 * This computer's checkout of the repository a project of another computer holds: the group's own project here when it
 * has one, else another checkout of it here. None when this computer has no checkout of it.
 */
export function localCheckoutPath(
  projects: readonly (GroupableProject & Pick<Project, 'path'>)[],
  projectId: string | null | undefined
): string | undefined {
  if (!projectId) return undefined
  const groupOf = projectGroupIds(projects)
  const group = groupOf.get(projectId)
  if (group === undefined) return undefined
  const here = projects.filter((project) => !project.node && project.path && groupOf.get(project.id) === group)
  return (here.find((project) => project.id === group) ?? here[0])?.path
}

/** Terminals of another computer this window found and whose tab was closed here: they are not shown again. */
const closedAttached = new Set<string>()
const attachedKey = (threadId: string, ptyId: string): string => `${threadId}\u0000${ptyId}`

/** The person closed the tab of a terminal this window did not start: it keeps running there and is not listed again. */
export function closeAttachedTerminal(threadId: string, ptyId: string): void {
  closedAttached.add(attachedKey(threadId, ptyId))
}

export function attachedTerminalClosed(threadId: string, ptyId: string): boolean {
  return closedAttached.has(attachedKey(threadId, ptyId))
}

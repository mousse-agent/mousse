import type { ProjectManager } from './ProjectManager'
import type { ThreadDataStore } from './ThreadDataStore'

export function resolveThreadProjectPath(
  projectManager: ProjectManager,
  threadStore: ThreadDataStore,
  threadId: string
): string | undefined {
  const thread = threadStore.getThread(threadId)
  if (!thread?.projectId) return undefined
  return projectManager.getProject(thread.projectId)?.path
}

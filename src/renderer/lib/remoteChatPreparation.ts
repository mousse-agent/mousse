import type { NodeId } from '../../shared/net'
import type { Thread } from '../../shared/types'
import { isThreadStarted } from '../../shared/threadTitle'
import type { ComposerWorkspace } from './newThread'

/**
 * A new chat in a project of another computer is made there while its person types the first message (`prepare`), so
 * that computer makes its worktree then instead of after Send. Its Send uses that chat. Best effort: when it fails, or
 * that computer is too old to take `prepare` (it makes nothing), Send makes the chat as before.
 *
 * Only a chat whose new worktree is chosen is made early. One made for a workspace the composer no longer shows (another
 * project, computer, branch or checkout) is left unsent there: that computer removes its worktree after a day, or when
 * this computer's next early chat replaces it, and the chat itself is never listed (it has no message).
 */
type Workspace = Pick<ComposerWorkspace, 'projectId' | 'node' | 'localOnly' | 'baseBranch'> & { worktreeEnabled?: boolean }

interface EarlyChat {
  key: string
  created: Promise<Thread | undefined>
}

/** By the composer draft it was made for (the empty thread here, or `__blank__`). */
const early = new Map<string, EarlyChat>()

function keyOf(workspace: Workspace): string | undefined {
  if (!workspace.node || !workspace.projectId || workspace.localOnly || !workspace.worktreeEnabled) return undefined
  return JSON.stringify([workspace.node, workspace.projectId, workspace.baseBranch ?? null])
}

export type CreateEarly = (projectId: string, opts: { worktreeEnabled: true; node: NodeId; prepare: true; baseBranch?: string }) => Promise<Thread>

/** Has the chat made there for `draftId`'s workspace, once per workspace. */
export function prepareRemoteChat(draftId: string, workspace: Workspace, create: CreateEarly): void {
  const key = keyOf(workspace)
  if (!key || early.get(draftId)?.key === key) return
  const created = create(workspace.projectId!, {
    worktreeEnabled: true,
    node: workspace.node as NodeId,
    prepare: true,
    ...(workspace.baseBranch ? { baseBranch: workspace.baseBranch } : {})
  }).catch(() => undefined)
  early.set(draftId, { key, created })
}

/**
 * The chat made early for `draftId`, for its Send, when it was made for the workspace being sent and has no message
 * yet (`current` reads it as listed now); undefined to make one as before. Each early chat is handed out once.
 */
export async function takeRemoteChat(draftId: string, workspace: Workspace, current: (id: string) => Thread | undefined): Promise<Thread | undefined> {
  const entry = early.get(draftId)
  if (!entry) return undefined
  early.delete(draftId)
  if (entry.key !== keyOf(workspace)) return undefined
  const thread = await entry.created
  if (!thread || thread.node !== workspace.node) return undefined
  const listed = current(thread.id) ?? thread
  return isThreadStarted(listed) || listed.archivedAt ? undefined : listed
}

/** Forgets every early chat (tests). */
export function resetRemoteChats(): void {
  early.clear()
}

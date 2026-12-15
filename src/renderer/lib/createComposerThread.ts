import type { NodeId } from '../../shared/net'
import type { PermissionMode } from '../../shared/permissionMode'
import type { ModelOverride } from '../../shared/providerInstances'
import type { Thread } from '../../shared/types'
import { computerFailureKind } from '../../shared/bridge/computerErrors'
import { showToast } from '../components/ui/Toast'
import { UNKNOWN_COMPUTER_NAME, useComputersStore } from './computers'
import type { ComposerWorkspace } from './newThread'
import { remoteErrorMessage } from './remoteComputers'
import { errorCodeOf } from './threadSetup'
import { adoptIncognitoDraft } from './incognitoDrafts'

/** Keep an asynchronous blank-composer creation from overriding later navigation. */
export async function createComposerThread(deps: {
  create: () => Promise<Thread>
  stillVisible: () => boolean
  activate: (thread: Thread) => void
  select: (id: string) => Promise<void>
}): Promise<string | null> {
  const thread = await deps.create()
  if (!deps.stillVisible()) return null
  deps.activate(thread)
  // A new thread on another computer has no transcript to read yet: its first message is sent
  // while it is opened, as fast as on this computer, instead of after that round trip.
  if (thread.node) void deps.select(thread.id).catch(() => undefined)
  else await deps.select(thread.id)
  return deps.stillVisible() ? thread.id : null
}

/**
 * The branch a new worktree starts from when it is not the project folder's own, in a project of the computer the chat
 * runs on. Another computer too old to take it refuses the create in words ("Update Mousse on …").
 */
export function composerBaseBranch(workspace: { projectId?: string; worktreeEnabled?: boolean; baseBranch?: string }): string | undefined {
  return workspace.projectId && workspace.worktreeEnabled && workspace.baseBranch ? workspace.baseBranch : undefined
}

/**
 * Whether sending the new chat makes a thread instead of using the empty one shown. An empty thread is reused only
 * where the chat is to run: the same computer, the same project, and the same mode (Private and Incognito are fixed
 * when a thread is created). A worktree from another branch also takes a new thread. A local model or mode picked before the
 * daemon finished creating the draft is applied on creation with the rest of the picks. The
 * composer and `prepareComposerThread` both ask this, so what the composer shows is what the send makes.
 */
export function composerCreatesThread(
  thread: Pick<Thread, 'projectId' | 'node' | 'localOnly' | 'incognito'> | undefined,
  workspace: Pick<ComposerWorkspace, 'projectId' | 'node' | 'localOnly' | 'incognito' | 'baseBranch' | 'model' | 'permissionMode'> & { worktreeEnabled?: boolean }
): boolean {
  return (
    !thread ||
    thread.projectId !== workspace.projectId ||
    (thread.node ?? undefined) !== (workspace.node ?? undefined) ||
    Boolean(thread.localOnly) !== Boolean(workspace.localOnly) ||
    Boolean(thread.incognito) !== Boolean(workspace.incognito) ||
    (!workspace.node && Boolean(workspace.model || workspace.permissionMode)) ||
    composerBaseBranch(workspace) !== undefined
  )
}

/**
 * What a chat on another computer keeps when setting its expiry there failed. A reply that was lost, or that did not
 * come in time, says nothing of whether that computer saved it, so the bar above the chat (which shows an expiry once that computer has one) is the
 * place to check. A refusal leaves the chat's earlier expiry, if it had one (an empty chat used again), or none.
 */
export function expiryNotSetLine(thread: Pick<Thread, 'expiresAt'>, node: NodeId, error: unknown): string {
  const name = useComputersStore.getState().byNode[node]?.name ?? UNKNOWN_COMPUTER_NAME
  const kind = computerFailureKind(error)
  if (kind === 'uncertain' || kind === 'no_answer')
    return `${name} didn’t confirm when this chat archives itself. The bar above the chat shows it if it was set.`
  const reason = remoteErrorMessage(error, name)
  return thread.expiresAt ? `This chat still archives at its earlier time. ${reason}` : `This chat won’t archive itself. ${reason}`
}

/**
 * Apply the blank composer's workspace selection before the first send. A chat for another computer is
 * created there (`node`), in that computer's project, and is then written to like any other thread.
 */
export async function prepareComposerThread(deps: {
  thread?: Thread
  workspace: ComposerWorkspace
  /**
   * The new thread is made for a message being sent now: the sidebar lists it as soon as it exists, rather than
   * after the selection, model and send round trips that follow. Off for a pick applied without a message.
   */
  started?: boolean
  create: (projectId: string | undefined, opts: { worktreeEnabled: boolean; node?: NodeId; localOnly?: boolean; incognito?: boolean; incognitoDraft?: string; expiresAt?: string; expiryStopsRun?: boolean; baseBranch?: string; started?: boolean; model?: ModelOverride; permissionMode?: PermissionMode; picked?: Array<'model' | 'permissionMode' | 'worktreeEnabled'>; rememberedChoices?: boolean }) => Promise<Thread>
  /**
   * The model and permission mode the composer shows. A thread made on this computer is made with them, so a send that
   * fails after it was made, and is retried on it, still runs with them. Another computer sets them afterwards.
   */
  shown?: { model?: ModelOverride; permissionMode?: PermissionMode }
  /** Which of the shown values the person picked (the checkout comes from `workspace.worktreePicked`); only those are remembered. */
  picked?: Array<'model' | 'permissionMode'>
  /** A new thread made here takes its project's remembered choices for what is not named in `shown`. */
  rememberedChoices?: boolean
  setWorktreeEnabled: (id: string, enabled: boolean, picked?: boolean) => Promise<Thread>
  /** Gives a reused empty draft the expiry picked for it. */
  setExpiry?: (id: string, expiresAt: string, stopsRun: boolean) => Promise<Thread>
  now?: () => number
  update: (thread: Thread) => void
  stillVisible: () => boolean
  activate: (thread: Thread) => void
  select: (id: string) => Promise<void>
}): Promise<string | null> {
  if (!deps.stillVisible()) return null
  const { thread, workspace } = deps
  const enabled = Boolean(workspace.projectId && workspace.worktreeEnabled)
  // The expiry counts from now, when the chat is created.
  const expiresAt = workspace.expiryMs !== undefined ? new Date((deps.now?.() ?? Date.now()) + workspace.expiryMs).toISOString() : undefined
  const expiry = expiresAt && !workspace.node ? { expiresAt, ...(workspace.expiryStopsRun ? { expiryStopsRun: true } : {}) } : {}
  // Another computer’s `threads.create` takes no expiry: it is set there right after (`threads.setExpiry`). The chat is
  // kept if that fails, so its message is still sent, and the person is told what expiry it has now, and why (an older
  // Mousse there says to update it). Its menu offers the expiry again.
  const expireThere = async (created: Thread): Promise<Thread> => {
    const node = workspace.node
    if (!expiresAt || !node || !deps.setExpiry) return created
    try {
      return await deps.setExpiry(created.id, expiresAt, workspace.expiryStopsRun === true)
    } catch (error) {
      showToast({ key: `expiry-not-set:${created.id}`, tone: 'error', message: expiryNotSetLine(created, node, error) })
      return created
    }
  }
  const baseBranch = composerBaseBranch(workspace)
  const pickedOnCreate: Array<'model' | 'permissionMode' | 'worktreeEnabled'> = [...(deps.picked ?? []), ...(workspace.worktreePicked ? ['worktreeEnabled' as const] : [])]
  const createThread = () =>
    createComposerThread({
      ...deps,
      // A new incognito chat's draft becomes the chat here, whichever send made it (the composer, a quick action): what
      // its key holds, tabs and browser session included, moves to the chat before anything else sees the chat.
      activate: (created) => {
        if (workspace.incognito && workspace.incognitoDraft) adoptIncognitoDraft(workspace.incognitoDraft, created)
        deps.activate(created)
      },
      create: async () => expireThere(await deps.create(workspace.projectId, {
          worktreeEnabled: enabled,
          ...(deps.started ? { started: true } : {}),
          // An incognito chat is private, in no project, with no worktree, branch or expiry (`Thread.incognito`). It is
          // asked private too, so a service that did not know `incognito` would still keep it off other devices.
          // Its draft's key names the browser session its tabs use: main gives that session to this chat (once).
          ...(workspace.incognito ? { incognito: true, localOnly: true, ...(workspace.incognitoDraft ? { incognitoDraft: workspace.incognitoDraft } : {}) } : workspace.localOnly ? { localOnly: true } : workspace.node ? { node: workspace.node } : {}),
          ...expiry,
          ...(baseBranch ? { baseBranch } : {}),
          ...(!workspace.node && deps.shown?.model ? { model: deps.shown.model } : {}),
          ...(!workspace.node && deps.shown?.permissionMode ? { permissionMode: deps.shown.permissionMode } : {}),
          ...(pickedOnCreate.length && !workspace.node ? { picked: pickedOnCreate } : {}),
          ...(deps.rememberedChoices && !workspace.node ? { rememberedChoices: true } : {})
        }))
    })
  if (!thread || composerCreatesThread(thread, workspace)) return createThread()
  // An unset choice is recorded too, so the thread keeps the one it was sent with. A pick is sent even when the composer
  // already gave it to the thread (to prepare its worktree), so the project remembers it.
  if (thread.worktreeEnabled !== enabled || workspace.worktreePicked) {
    let updated: Thread
    try {
      updated = workspace.worktreePicked ? await deps.setWorktreeEnabled(thread.id, enabled, true) : await deps.setWorktreeEnabled(thread.id, enabled)
    } catch (error) {
      // The empty thread already has a workspace of the other kind (a worktree, or its project folder with a terminal
      // open in it): a new thread carries the checkout the composer shows.
      if (errorCodeOf(error) !== 'worktree_locked') throw error
      return deps.stillVisible() ? createThread() : null
    }
    if (!deps.stillVisible()) return null
    deps.update(updated)
  }
  if (expiresAt && deps.setExpiry) {
    // An empty chat of another computer, used again (a send that failed, tried again), is kept as a new one is.
    const updated = workspace.node ? await expireThere(thread) : await deps.setExpiry(thread.id, expiresAt, workspace.expiryStopsRun === true)
    if (!deps.stillVisible()) return null
    if (updated !== thread) deps.update(updated)
  }
  return deps.stillVisible() ? thread.id : null
}

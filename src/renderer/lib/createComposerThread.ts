import type { NodeId } from '../../shared/net'
import type { PermissionMode } from '../../shared/permissionMode'
import type { ModelOverride } from '../../shared/providerInstances'
import type { Thread } from '../../shared/types'
import { computerFailureKind } from '../../shared/bridge/computerErrors'
import { showToast } from '../components/ui/Toast'
import { UNKNOWN_COMPUTER_NAME, useComputersStore } from './computers'
import type { ComposerWorkspace } from './newThread'
import { remoteErrorMessage } from './remoteComputers'
import { sameModel, setupRefusalCause, setupRefusalLine } from './threadSetup'
import { useAppStore } from '../stores/appStore'

/**
 * The branch a new worktree starts from when it is not the project folder's own, in a project of the computer the chat
 * runs on. Another computer too old to take it refuses the create in words ("Update Mousse on …").
 */
export function composerBaseBranch(workspace: { projectId?: string; worktreeEnabled?: boolean; baseBranch?: string }): string | undefined {
  return workspace.projectId && workspace.worktreeEnabled && workspace.baseBranch ? workspace.baseBranch : undefined
}

/**
 * Whether sending the new chat makes a thread instead of using the empty one shown. An empty thread is reused only
 * where the chat is to run: the same computer, the same project, and the same mode (Private is fixed when a thread
 * is created). A worktree from another branch also takes a new thread. A local model picked before the
 * daemon finished creating the draft is applied on creation; a mode goes with the first message. The
 * composer and `prepareComposerThread` both ask this, so what the composer shows is what the send makes.
 */
export function composerCreatesThread(
  thread: Pick<Thread, 'projectId' | 'node' | 'localOnly'> | undefined,
  workspace: Pick<ComposerWorkspace, 'projectId' | 'node' | 'localOnly' | 'baseBranch' | 'model'> & { worktreeEnabled?: boolean }
): boolean {
  return (
    !thread ||
    thread.projectId !== workspace.projectId ||
    (thread.node ?? undefined) !== (workspace.node ?? undefined) ||
    Boolean(thread.localOnly) !== Boolean(workspace.localOnly) ||
    (!workspace.node && Boolean(workspace.model)) ||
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

type NewThreadOptions = NonNullable<Parameters<typeof window.mousse.threads.create>[2]>

/**
 * The thread a new chat's first message goes to, on the workspace its composer shows: `thread`, the empty one it uses,
 * or a new one. A chat for another computer is created there (`node`), in that computer's project, and is then written
 * to like any other thread. Fails with `worktree_locked` when `thread` already has a workspace of the other kind (a
 * worktree, or its project folder with a terminal open in it).
 */
export async function prepareComposerThread(deps: {
  thread?: Thread
  workspace: ComposerWorkspace
  /** The new thread is made for a message being sent now: the sidebar lists it as soon as it exists. */
  started?: boolean
  /** The request the new thread's id follows from (`threadIdOfRequest`). */
  requestId?: string
  create: (projectId: string | undefined, opts: NewThreadOptions) => Promise<Thread>
  /**
   * The model and permission mode the composer shows. A new thread is made with them, so a send that fails after it was
   * made, and is retried on it, still runs with them.
   */
  shown?: { model?: ModelOverride; permissionMode?: PermissionMode }
  /** Which of the shown values the person picked (the checkout comes from `workspace.worktreePicked`); only those are remembered. */
  picked?: Array<'model' | 'permissionMode'>
  /** A new thread made here takes its project's remembered choices for what is not named in `shown`. */
  rememberedChoices?: boolean
  setWorktreeEnabled: (id: string, enabled: boolean, picked?: boolean) => Promise<Thread>
  /** Gives a reused empty draft the expiry picked for it. */
  setExpiry: (id: string, expiresAt: string, stopsRun: boolean) => Promise<Thread>
}): Promise<Thread> {
  const { thread, workspace } = deps
  const enabled = Boolean(workspace.projectId && workspace.worktreeEnabled)
  // The expiry counts from now, when the chat is created.
  const expiresAt = workspace.expiryMs !== undefined ? new Date(Date.now() + workspace.expiryMs).toISOString() : undefined
  // Another computer’s `threads.create` takes no expiry: it is set there right after (`threads.setExpiry`). The chat is
  // kept if that fails, so its message is still sent, and the person is told what expiry it has now, and why (an older
  // Mousse there says to update it). Its menu offers the expiry again.
  const expireThere = async (created: Thread): Promise<Thread> => {
    const node = workspace.node
    if (!expiresAt || !node) return created
    try {
      return await deps.setExpiry(created.id, expiresAt, workspace.expiryStopsRun === true)
    } catch (error) {
      showToast({ key: `expiry-not-set:${created.id}`, tone: 'error', message: expiryNotSetLine(created, node, error) })
      return created
    }
  }
  if (!thread) {
    const baseBranch = composerBaseBranch(workspace)
    const picked: NewThreadOptions['picked'] = [...(deps.picked ?? []), ...(workspace.worktreePicked ? ['worktreeEnabled' as const] : [])]
    return expireThere(await deps.create(workspace.projectId, {
      worktreeEnabled: enabled,
      ...(deps.requestId ? { requestId: deps.requestId } : {}),
      ...(deps.started ? { started: true } : {}),
      ...(workspace.localOnly ? { localOnly: true } : workspace.node ? { node: workspace.node } : {}),
      ...(expiresAt && !workspace.node ? { expiresAt, ...(workspace.expiryStopsRun ? { expiryStopsRun: true } : {}) } : {}),
      ...(baseBranch ? { baseBranch } : {}),
      ...(deps.shown?.model ? { model: deps.shown.model } : {}),
      ...(deps.shown?.permissionMode ? { permissionMode: deps.shown.permissionMode } : {}),
      ...(picked?.length && !workspace.node ? { picked } : {}),
      ...(deps.rememberedChoices && !workspace.node ? { rememberedChoices: true } : {})
    }))
  }
  let ready = thread
  // An unset choice is recorded too, so the thread keeps the one it was sent with. A pick is sent even when the composer
  // already gave it to the thread (to prepare its worktree), so the project remembers it.
  if (thread.worktreeEnabled !== enabled || workspace.worktreePicked)
    ready = workspace.worktreePicked ? await deps.setWorktreeEnabled(thread.id, enabled, true) : await deps.setWorktreeEnabled(thread.id, enabled)
  // An empty chat of another computer, used again (a send that failed, tried again), is kept as a new one is.
  if (expiresAt) ready = workspace.node ? await expireThere(ready) : await deps.setExpiry(thread.id, expiresAt, workspace.expiryStopsRun === true)
  return ready
}

/** The settings of a thread could not be applied, so nothing was sent; `message` says what to do. */
export class SetupRefusedError extends Error {
  readonly cause: ReturnType<typeof setupRefusalCause>
  constructor(code: string, computer: string) {
    super(setupRefusalLine(code, computer))
    this.cause = setupRefusalCause(code, computer)
  }
}

/**
 * The thread with its settings as read once (what its creation answered, else as it was shown), and given `model` when
 * it lacks it, only on that revision, so a change from elsewhere is never written over. A refusal sends nothing
 * (`SetupRefusedError`), and the composer then shows what the thread really has.
 */
export async function threadOnModel(basis: Thread, model: ModelOverride | undefined, computer: string): Promise<Thread> {
  let thread = basis
  if (typeof thread.settingsRevision !== 'number') {
    const fresh = await window.mousse.threads.get(basis.id).catch(() => null)
    if (!fresh || typeof fresh.settingsRevision !== 'number') throw new SetupRefusedError(fresh ? 'computer_outdated' : 'failed', computer)
    thread = fresh
  }
  if (!model || sameModel(thread.modelOverride, model)) return thread
  const result = await window.mousse.threads.applyModel(thread.id, model, thread.settingsRevision!)
  if (result.thread) useAppStore.getState().upsertThread(result.thread)
  if (!result.ok) throw new SetupRefusedError(result.code, computer)
  if (typeof result.thread?.settingsRevision !== 'number') throw new SetupRefusedError('computer_outdated', computer)
  return result.thread
}

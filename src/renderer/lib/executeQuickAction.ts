import { projectGroupIds } from '../../shared/projectGroups'
import type { QuickAction } from './quickActions'
import { useAppStore } from '../stores/appStore'
import { composerThreadActions } from './composerThreadActions'
import { prepareComposerThread } from './createComposerThread'
import { holdNewChat } from './pendingThreadRows'
import { normalizePermissionMode, type PermissionMode } from '../../shared/permissionMode'
import { listingServes, type ModelOverride } from '../../shared/providerInstances'
import type { SendExpectation, Thread } from '../../shared/types'
import { pickerListsModel, pickerProviders, projectScope, scopeKey, useProviderSnapshotsStore, type PickerProvider } from './providerSnapshots'
import { composerCreatesThread } from './createComposerThread'
import { newThreadPickFor } from './newThreadPicks'
import { composerWorkspaceFor, isNewEmptyThread, isWorkspacePending, localWorkspaceFor, rememberedChoiceOf, type ComposerWorkspace } from './newThread'
import { boundSendRefusal, sameModel, sendIsFirst, setupRefusalLine } from './threadSetup'
import { modeOnModel } from '../components/ComposerPermissionPicker'
import { computerComposerOptions, readComputerModels } from './computerModels'
import { remotePermissionMode } from './remoteComputers'
import { UNKNOWN_COMPUTER_NAME, useComputersStore } from './computers'
import { cannotRunOn, type CannotRun } from './cannotRun'
import type { NodeId } from '../../shared/net'

const TERMINAL_SPAWN_TIMEOUT_MS = 15_000
const TERMINAL_SPAWN_POLL_MS = 150

/** The new chat is already being prepared by another send; nothing was started. */
export class WorkspaceBusyError extends Error {
  constructor() {
    super('Busy: the new chat is still being prepared.')
    this.name = 'WorkspaceBusyError'
  }
}

function requireActiveProfile(profileId: string): ReturnType<typeof useAppStore.getState> {
  const current = useAppStore.getState()
  if (!profileId || current.profileId !== profileId) {
    throw new Error('Profile changed while the quick action was running.')
  }
  return current
}

/**
 * On a new chat, applies the workspace picked in the composer or the side card
 * (project, new worktree) before the first send, like the composer does.
 * Returns the thread to send to, or null if the user moved away meanwhile.
 * `beforeSwitch` runs with the new thread just before it is shown, when the pick needs a new thread.
 * `sending`: a message goes to the thread next, so a new thread is listed in the sidebar at once.
 */
export async function threadForSend(profileId: string, beforeSwitch?: (threadId: string) => void): Promise<string | null> {
  // A thread made for a terminal sends nothing, so it is made on the profile's defaults and nothing is bound.
  return (await preparedThreadForSend(profileId, beforeSwitch, false))?.threadId ?? null
}

/** A new chat's thread could not be given what was picked for it, so nothing was sent; the message says why. */
export class SetupRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SetupRefusedError'
  }
}

/**
 * What the first message of a chat runs on (`expect`), as the composer's Send binds it: the thread's model, and the
 * mode this message chooses for it: the one picked for the chat, else the thread's own, else the last picked, else the
 * default of the computer that runs it, held to what the model has.
 * `model` is given to the thread first, only on the revision last read. A refusal sends nothing (`SetupRefusedError`);
 * null when the chat was left meanwhile.
 */
async function firstExpectation(basis: Thread, wanted: { model?: ModelOverride; pickedMode?: PermissionMode; lastMode?: PermissionMode; defaultMode?: PermissionMode }, stillVisible: () => boolean): Promise<SendExpectation | null> {
  const node = basis.node as NodeId | undefined
  const permission = node ? (computerComposerOptions(node) ?? await readComputerModels(node).catch(() => undefined))?.permission : undefined
  if (!stillVisible()) return null
  const thread = wanted.model && !sameModel(basis.modelOverride, wanted.model) ? await withModel(basis, wanted.model, stillVisible) : basis
  if (!thread) return null
  const mode = wanted.pickedMode ?? thread.permissionMode ?? wanted.lastMode
  const shown = node ? remotePermissionMode(mode, permission) : mode ?? normalizePermissionMode(wanted.defaultMode)
  const model = thread.modelOverride
  return {
    permissionMode: modeOnModel(shown, model && listedProviders(node, thread.projectId).find((entry) => listingServes(entry, model))),
    ...(model ? { model } : {}),
    ...(typeof thread.settingsRevision === 'number' ? { settingsRevision: thread.settingsRevision } : {})
  }
}

/** The thread given `model`, only on the revision last read. A refusal sends nothing; null when the chat was left meanwhile. */
async function withModel(basis: Thread, model: ModelOverride, stillVisible: () => boolean): Promise<Thread | null> {
  const computer = basis.node ? useComputersStore.getState().byNode[basis.node as NodeId]?.name ?? UNKNOWN_COMPUTER_NAME : 'this computer'
  let thread = basis
  if (typeof thread.settingsRevision !== 'number') {
    const fresh = await window.mousse.threads.get(basis.id).catch(() => null)
    if (!stillVisible()) return null
    if (!fresh || typeof fresh.settingsRevision !== 'number') throw new SetupRefusedError(setupRefusalLine(fresh ? 'computer_outdated' : 'failed', computer))
    thread = fresh
    if (sameModel(thread.modelOverride, model)) return thread
  }
  const result = await window.mousse.threads.applyModel(thread.id, model, thread.settingsRevision!)
  if (result.thread) useAppStore.getState().upsertThread(result.thread)
  if (!stillVisible()) return null
  if (!result.ok) throw new SetupRefusedError(setupRefusalLine(result.code, computer))
  return result.thread
}

/** The model listings a composer on that computer (this one without `node`) picks from, as far as they are read. */
function listedProviders(node: NodeId | undefined, projectId: string | undefined): PickerProvider[] {
  return node
    ? pickerProviders(undefined, computerComposerOptions(node)?.providers ?? [])
    : pickerProviders(useProviderSnapshotsStore.getState().scopes[scopeKey(projectScope(projectId))]?.snapshots, [])
}

/**
 * What a new chat takes from the last picks (`newThreadPicks.ts`), as the composer shows it: each of the model and mode
 * that neither the chat nor its project chose, unless the project follows the profile's setting. A model the computer
 * that runs the chat does not list (or whose listing is not read yet) is left out, so that computer's default stands.
 */
function lastPicksFor(store: ReturnType<typeof useAppStore.getState>, workspace: ComposerWorkspace): { model?: ModelOverride; permissionMode?: PermissionMode } {
  const project = workspace.projectId ? store.projects.find((entry) => entry.id === workspace.projectId) : undefined
  const defaults = project?.threadDefaults
  const own = workspace.node ? { model: defaults?.model ?? undefined, permissionMode: defaults?.permissionMode ?? undefined } : rememberedChoiceOf(store.projects, workspace.projectId)
  const pick = newThreadPickFor(store.newThreadPicks, workspace.node)
  const permissionMode = !workspace.permissionMode && defaults?.permissionMode !== null && !own?.permissionMode ? pick.permissionMode : undefined
  let model = !workspace.model && defaults?.model !== null && !own?.model ? pick.model : undefined
  if (model && !pickerListsModel(model, listedProviders(workspace.node, workspace.projectId))) model = undefined
  return { ...(model ? { model } : {}), ...(permissionMode ? { permissionMode } : {}) }
}

/**
 * `threadForSend` with what the first turn of a new chat is bound to: what was picked for the chat (its draft's model
 * and mode), else its project's remembered choices, else the last picks, else the default mode, as the composer shows them.
 */
async function preparedThreadForSend(profileId: string, beforeSwitch?: (threadId: string) => void, bind = true): Promise<{ threadId: string; expect?: SendExpectation } | null> {
  const store = requireActiveProfile(profileId)
  const startId = store.activeThreadId
  const thread = store.threads.find((entry) => entry.id === startId)
  if (!isNewEmptyThread(startId, thread, store.messages.length)) {
    if (!startId) return null
    // A thread made for its first message and still without one is bound like a new chat's first send
    // (`Thread.firstSendPending`), whichever route reaches it; with a turn under way it is not the first, and queues.
    if (bind && thread && sendIsFirst(thread, store.turnStates[startId]?.phase, store.threadActivity[startId])) {
      const defaultMode = normalizePermissionMode((await window.mousse.settings.get()).permissions?.defaultMode)
      const expect = await firstExpectation(thread, { defaultMode }, () => true)
      return { threadId: startId, ...(expect ? { expect } : {}) }
    }
    return { threadId: startId }
  }
  // One preparation at a time: a composer send or another action already owns this thread. A Send holds it from its
  // click (`holdNewChat`), before its composer lock renders.
  if (isWorkspacePending(store)) throw new WorkspaceBusyError()
  const releaseHold = holdNewChat(profileId, startId)
  if (!releaseHold) throw new WorkspaceBusyError()
  let targetId = startId
  // Marked before the first await, so the composer and the side card see it at once.
  store.setWorkspacePending(profileId, startId, true)
  const stillVisible = () => {
    const current = useAppStore.getState()
    return current.profileId === profileId && current.activeThreadId === targetId
  }
  try {
    // A message goes where the chat runs: a new chat for another computer is made there. A terminal is opened here.
    const draft = store.composerWorkspaceDrafts[startId ?? '__blank__']
    const workspace = bind ? composerWorkspaceFor(draft, thread, store.projects) : localWorkspaceFor(draft, thread, store.projects)
    const defaultMode = bind ? normalizePermissionMode((await window.mousse.settings.get()).permissions?.defaultMode) : undefined
    if (!stillVisible()) return null
    const creates = composerCreatesThread(thread, workspace)
    const lastPicks = bind ? lastPicksFor(store, workspace) : {}
    const model = workspace.model ?? lastPicks.model
    let made: Thread | undefined
    const threadId = await prepareComposerThread({
      thread,
      workspace,
      // A thread made for a message is listed at once; one made for a terminal stays an unlisted draft.
      started: bind,
      ...composerThreadActions(),
      ...(bind ? {
        shown: model ? { model } : {},
        picked: workspace.model ? ['model' as const] : [],
        rememberedChoices: true
      } : {}),
      stillVisible,
      activate: (created) => {
        made = created
        const current = useAppStore.getState()
        current.upsertThread(created)
        current.setComposerWorkspaceDraft(startId)
        targetId = created.id
        current.setWorkspacePending(profileId, created.id, true)
        beforeSwitch?.(created.id)
        current.switchToThread(created.id)
      }
    })
    if (!threadId) return null
    // Bound to the thread as it was made, else as it was shown at the start (the empty thread this send reuses).
    const basis = made ?? (!creates && thread?.id === threadId ? thread : undefined)
    if (!bind || !basis) return { threadId }
    // An empty thread reused for the chat was made before the model it shows: it is given it now. One of this computer
    // lacks only a last pick, since a model picked for the chat makes a new thread.
    const lacks = !made && (basis.node || !basis.modelOverride) ? model : undefined
    const expect = await firstExpectation(basis, { model: lacks, pickedMode: workspace.permissionMode, lastMode: lastPicks.permissionMode, defaultMode }, stillVisible)
    return expect && { threadId, expect }
  } finally {
    releaseHold()
    const current = useAppStore.getState()
    current.setWorkspacePending(profileId, startId, false)
    current.setWorkspacePending(profileId, targetId, false)
  }
}

async function sendToActiveThread(content: string, profileId: string): Promise<void> {
  const mode = requireActiveProfile(profileId).chatMode
  const trimmed = content.trim()
  if (!trimmed) return
  let prepared: { threadId: string; expect?: SendExpectation } | null
  try {
    prepared = await preparedThreadForSend(profileId)
  } catch (error) {
    // The settings picked for a new chat on another computer could not be set there: its line says what to do.
    if (error instanceof WorkspaceBusyError || error instanceof SetupRefusedError) throw error
    requireActiveProfile(profileId)
    throw new Error('Failed to send message.')
  }
  if (!prepared) return
  const activeThreadId = prepared.threadId
  const store = requireActiveProfile(profileId)
  // Promote drafts immediately so switching away mid-title still lists the thread.
  const current = store.threads.find((t) => t.id === activeThreadId)
  if (current && !current.startedAt) {
    store.upsertThread({
      ...current,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    })
  }
  const finishPrompt = store.beginPromptSend(profileId, activeThreadId)
  try {
    const result = await window.mousse.orchestrator.sendToThread(activeThreadId, {
      content: trimmed,
      mode,
      ...(prepared.expect ? { expect: prepared.expect } : {}),
      // Resolve once the send is accepted or queued, not when the turn ends: the action's run belongs to the click.
      await: 'ack'
    })
    // A send the daemon refused ran nothing (a bound one whose thread's settings changed meanwhile, among others).
    if (result.error && result.requestAcknowledged === false) throw result.error
    requireActiveProfile(profileId)
  } catch (error) {
    requireActiveProfile(profileId)
    // Settings changed since they were shown: the thread is read again, so the composer shows what it really runs.
    const refusal = boundSendRefusal(error, Boolean(prepared.expect))
    if (refusal) void window.mousse.threads.get(activeThreadId).then((thread) => { if (thread) useAppStore.getState().upsertThread(thread) }).catch(() => undefined)
    throw new Error(refusal ?? 'Failed to send message.')
  } finally {
    finishPrompt()
  }
}

/** Type 1: send the payload in the current chat (queues when a turn is active). */
export async function executeSendInCurrentChat(action: QuickAction, profileId: string): Promise<void> {
  await sendToActiveThread(action.payload, profileId)
}

/** Type 2: create a new chat, select it, then send the payload there. */
export async function executeSendInNewChat(action: QuickAction, profileId: string): Promise<void> {
  const store = requireActiveProfile(profileId)
  const mode = store.chatMode
  const trimmed = action.payload.trim()
  if (!trimmed) return
  // On the computer the chat shown runs on: a thread of another computer, or a new chat for one.
  const shown = store.threads.find((entry) => entry.id === store.activeThreadId)
  const workspace = composerWorkspaceFor(store.composerWorkspaceDrafts[store.activeThreadId ?? '__blank__'], shown, store.projects)
  const node = workspace.node
  const projectId = action.projectId ? workspace.projectId : undefined
  if (action.projectId && !projectId) throw new Error('Open a thread in this project to run the action.')
  let finishPrompt: (() => void) | undefined
  try {
    const thread = await window.mousse.threads.createAndSelect(action.label.slice(0, 60), projectId, node ? { node } : projectId ? { rememberedChoices: true } : undefined)
    const current = requireActiveProfile(profileId)
    // createAndSelect broadcasts selection; mirror it locally for instant feedback.
    current.switchToThread(thread.id)
    finishPrompt = current.beginPromptSend(profileId, thread.id)
    const result = await window.mousse.orchestrator.sendToThread(thread.id, { content: trimmed, mode, await: 'ack' })
    if (result.error && result.requestAcknowledged === false) throw result.error
    requireActiveProfile(profileId)
  } catch {
    requireActiveProfile(profileId)
    throw new Error('Failed to create chat / send message.')
  } finally {
    finishPrompt?.()
  }
}

/**
 * Type 3: open a new Mousse terminal tab, focus it, and run the command there.
 * The new tab becomes the thread's active tab (`addProjectTerminalTab`) and the
 * terminal surface opens. `ProjectTerminalPanel` spawns the shell when that view
 * is shown. We then wait for the live PTY and type the command.
 */
export async function executeBashInNewTerminal(action: QuickAction, profileId: string): Promise<void> {
  const command = action.payload.trim()
  if (!command) throw new Error('Empty command.')
  const store = requireActiveProfile(profileId)
  const tabId = store.addProjectTerminalTab(store.activeThreadId)
  store.updateProjectTerminalTab(tabId, { title: action.label.slice(0, 40) || 'Terminal', ...(action.label.trim() ? { quickAction: action.label.trim().slice(0, 60) } : {}) })
  store.openSurfaceKind('terminal')

  const deadline = Date.now() + TERMINAL_SPAWN_TIMEOUT_MS
  for (;;) {
    const tab = requireActiveProfile(profileId).projectTerminalTabs.find((entry) => entry.id === tabId)
    if (tab?.ptyId) {
      const alive = await window.mousse.pty.isAlive(tab.ptyId, tab.ownerThreadId ?? undefined).catch(() => false)
      requireActiveProfile(profileId)
      if (alive) {
        await window.mousse.pty.write(tab.ptyId, `${command}\n`, tab.ownerThreadId ?? undefined)
        requireActiveProfile(profileId)
        return
      }
    }
    if (Date.now() > deadline) throw new Error('Terminal did not start in time.')
    await new Promise((resolve) => setTimeout(resolve, TERMINAL_SPAWN_POLL_MS))
  }
}

/**
 * Why `action` can't run from the chat shown: the computer it would work on does not let this one. A command run from a
 * new chat works here, wherever the chat is set to run.
 */
export function quickActionRefused(
  action: QuickAction,
  threadId: string | null,
  { threads, composerWorkspaceDrafts, projects } = useAppStore.getState(),
  devices = useComputersStore.getState().devices
): CannotRun | undefined {
  const thread = threads.find((entry) => entry.id === threadId)
  const node = action.kind === 'bash' ? thread?.node : composerWorkspaceFor(composerWorkspaceDrafts[threadId ?? '__blank__'], thread, projects).node
  return cannotRunOn(node, devices)
}

export async function executeQuickAction(action: QuickAction, profileId: string): Promise<void> {
  const refused = quickActionRefused(action, requireActiveProfile(profileId).activeThreadId)
  if (refused) throw new Error(refused.reason)
  if (action.projectId) {
    const store = requireActiveProfile(profileId)
    const thread = store.threads.find((entry) => entry.id === store.activeThreadId)
    const draft = store.composerWorkspaceDrafts[store.activeThreadId ?? '__blank__']
    const workspace = composerWorkspaceFor(draft, thread, store.projects)
    const checkout = workspace.projectId
    if (action.kind === 'bash' && workspace.node && (thread?.node !== workspace.node || thread.projectId !== checkout)) {
      throw new Error('Start the thread on that computer before running a command.')
    }
    const groups = projectGroupIds(store.projects)
    if (!checkout || (groups.get(checkout) ?? checkout) !== (groups.get(action.projectId) ?? action.projectId)) {
      throw new Error('Open a thread in this project to run the action.')
    }
  }
  if (action.kind === 'send-new-chat') return executeSendInNewChat(action, profileId)
  if (action.kind === 'bash') return executeBashInNewTerminal(action, profileId)
  return executeSendInCurrentChat(action, profileId)
}

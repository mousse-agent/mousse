import { projectGroupIds } from '../../shared/projectGroups'
import type { QuickAction } from './quickActions'
import { useAppStore } from '../stores/appStore'
import { composerThreadActions } from './composerThreadActions'
import { prepareComposerThread } from './createComposerThread'
import { holdNewChat } from './pendingThreadRows'
import { normalizePermissionMode, type PermissionMode } from '../../shared/permissionMode'
import type { ModelOverride } from '../../shared/providerInstances'
import type { SendExpectation, Thread } from '../../shared/types'
import { pickerListsModel, pickerProviders, projectScope, scopeKey, useProviderSnapshotsStore } from './providerSnapshots'
import { composerCreatesThread } from './createComposerThread'
import { newThreadPickFor } from './newThreadPicks'
import { composerWorkspaceFor, isNewEmptyThread, isWorkspacePending, localWorkspaceFor, rememberedChoiceOf, type ComposerWorkspace } from './newThread'
import { boundSendRefusal, needsSetup, sameModel, sendIsFirst, setupRefusalLine, type ThreadSetup } from './threadSetup'
import { computerComposerOptions, readComputerModels } from './computerModels'
import { remotePermissionView } from './remoteComputers'
import { UNKNOWN_COMPUTER_NAME, useComputersStore } from './computers'
import type { NodeId } from '../../shared/net'
import { composerIdOf, composerKeyOf } from './composerKey'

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
 * Sets the composer's busy state from what a send in `threadId` did, while that thread is still the one
 * shown: the busy state belongs to the shown thread, and another thread's send must not change it.
 */
function settleLoading(profileId: string, threadId: string | null, active: boolean): void {
  const store = requireActiveProfile(profileId)
  if (store.activeThreadId === threadId) store.setLoading(active)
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

/** What a send's turn must run on: the model, mode and revision of the thread as made or shown (`expect`). */
function expectationOf(thread: Thread, defaultMode: Thread['permissionMode']): SendExpectation | undefined {
  const permissionMode = thread.permissionMode ?? defaultMode
  if (!permissionMode) return undefined
  return {
    permissionMode,
    ...(thread.modelOverride ? { model: thread.modelOverride } : {}),
    ...(typeof thread.settingsRevision === 'number' ? { settingsRevision: thread.settingsRevision } : {})
  }
}

/** A new chat's thread could not be given what was picked for it, so nothing was sent; the message says why. */
export class SetupRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SetupRefusedError'
  }
}

/**
 * What the first message of a new chat on another computer runs on, as the composer's Send does: that computer makes
 * the thread with neither the model nor the permission mode picked for the chat, so they are set there, each only on
 * the revision this send last read (`threads.applySettings`), and the send is bound to the result. Without a pick, the
 * mode is the one shown, that computer's default within what it lets this device have. A refusal sends nothing
 * (`SetupRefusedError`); null when the chat was left meanwhile.
 */
async function remoteExpectation(basis: Thread, workspace: ComposerWorkspace, stillVisible: () => boolean): Promise<SendExpectation | null> {
  const node = basis.node as NodeId
  // A mode above what that computer lets this device use is set, and shown, as that limit.
  const permission = (computerComposerOptions(node) ?? await readComputerModels(node).catch(() => undefined))?.permission
  if (!stillVisible()) return null
  const mode = workspace.permissionMode ? remotePermissionView({ threadMode: workspace.permissionMode, permission }).mode : undefined
  const thread = await withSetup(basis, { model: workspace.model, permissionMode: mode }, stillVisible)
  if (!thread) return null
  return {
    permissionMode: remotePermissionView({ threadMode: thread.permissionMode, permission }).mode,
    ...(thread.modelOverride ? { model: thread.modelOverride } : {}),
    settingsRevision: thread.settingsRevision!
  }
}

/**
 * The thread given the model and mode it lacks, each set only on the revision last read (`threads.applySettings`). A
 * refusal sends nothing (`SetupRefusedError`); null when the chat was left meanwhile.
 */
async function withSetup(basis: Thread, wanted: { model?: ModelOverride; permissionMode?: PermissionMode }, stillVisible: () => boolean): Promise<Thread | null> {
  const computer = basis.node ? useComputersStore.getState().byNode[basis.node as NodeId]?.name ?? UNKNOWN_COMPUTER_NAME : 'this computer'
  const setupFor = (thread: Thread): ThreadSetup => ({
    ...(wanted.model && !sameModel(thread.modelOverride, wanted.model) ? { model: wanted.model } : {}),
    ...(wanted.permissionMode && thread.permissionMode !== wanted.permissionMode ? { permissionMode: wanted.permissionMode } : {})
  })
  let thread = basis
  // Read first when its revision is not known: the send is bound to it.
  if (typeof thread.settingsRevision !== 'number') {
    const fresh = await window.mousse.threads.get(basis.id).catch(() => null)
    if (!stillVisible()) return null
    if (!fresh || typeof fresh.settingsRevision !== 'number') throw new SetupRefusedError(setupRefusalLine(fresh ? 'computer_outdated' : 'failed', computer))
    thread = fresh
  }
  const setup = setupFor(thread)
  if (!needsSetup(setup)) return thread
  const result = await window.mousse.threads.applySettings(thread.id, setup, thread.settingsRevision!)
  if (result.thread) useAppStore.getState().upsertThread(result.thread)
  if (!stillVisible()) return null
  if (!result.ok || typeof result.thread?.settingsRevision !== 'number') throw new SetupRefusedError(setupRefusalLine(result.ok ? 'computer_outdated' : result.code, computer))
  return result.thread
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
  if (model) {
    const providers = workspace.node
      ? pickerProviders(undefined, computerComposerOptions(workspace.node)?.providers ?? [])
      : pickerProviders(useProviderSnapshotsStore.getState().scopes[scopeKey(projectScope(workspace.projectId))]?.snapshots, [])
    if (!pickerListsModel(model, providers)) model = undefined
  }
  return { ...(model ? { model } : {}), ...(permissionMode ? { permissionMode } : {}) }
}

/**
 * `threadForSend` with what the first turn of a new chat is bound to. A thread it makes is made with what was picked for
 * the chat (its draft's model and mode), else its project's remembered choices, else the profile's default mode, as the
 * composer shows them; the send then runs only on what that thread was made with.
 */
async function preparedThreadForSend(profileId: string, beforeSwitch?: (threadId: string) => void, bind = true): Promise<{ threadId: string; expect?: SendExpectation } | null> {
  const store = requireActiveProfile(profileId)
  const startId = store.activeThreadId
  // The new chat's own key: a new incognito chat's is never the ordinary blank composer's (`composerKeyOf`).
  const startComposerId = composerIdOf(store)
  const thread = store.threads.find((entry) => entry.id === startId)
  if (!isNewEmptyThread(startId, thread, store.messages.length)) {
    if (!startId) return null
    // A thread made for its first message and still without one is bound like a new chat's first send
    // (`Thread.firstSendPending`), whichever route reaches it; with a turn under way it is not the first, and queues.
    if (bind && thread && sendIsFirst(thread, store.turnStates[startId]?.phase, store.threadActivity[startId])) {
      const defaultMode = normalizePermissionMode((await window.mousse.settings.get()).permissions?.defaultMode)
      const expect = expectationOf(thread, defaultMode)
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
    return current.profileId === profileId && current.activeThreadId === targetId && (targetId !== null || composerIdOf(current) === startComposerId)
  }
  try {
    // A message goes where the chat runs: a new chat for another computer is made there. A terminal is opened here.
    const draft = store.composerWorkspaceDrafts[composerKeyOf(store)]
    const workspace = bind ? composerWorkspaceFor(draft, thread, store.projects) : localWorkspaceFor(draft, thread, store.projects)
    const defaultMode = bind ? normalizePermissionMode((await window.mousse.settings.get()).permissions?.defaultMode) : undefined
    if (!stillVisible()) return null
    const creates = composerCreatesThread(thread, workspace)
    // As the composer shows it: picked, else the project's, else the last picked for that computer (unless the project
    // follows the profile's setting), else the profile's default.
    const lastPicks = bind ? lastPicksFor(store, workspace) : {}
    const permissionMode = workspace.permissionMode ?? rememberedChoiceOf(store.projects, workspace.projectId)?.permissionMode ?? lastPicks.permissionMode ?? defaultMode
    const model = workspace.model ?? lastPicks.model
    let made: Thread | undefined
    const threadId = await prepareComposerThread({
      thread,
      workspace,
      // A thread made for a message is listed at once; one made for a terminal stays an unlisted draft.
      started: bind,
      ...composerThreadActions(),
      ...(bind ? {
        shown: { ...(permissionMode ? { permissionMode } : {}), ...(model ? { model } : {}) },
        picked: [...(workspace.model ? ['model' as const] : []), ...(workspace.permissionMode ? ['permissionMode' as const] : [])],
        rememberedChoices: true
      } : {}),
      stillVisible,
      activate: (created) => {
        made = created
        const current = useAppStore.getState()
        current.upsertThread(created)
        // A new incognito chat's draft was given to the chat already (`adoptIncognitoDraft`, in `prepareComposerThread`).
        current.setComposerWorkspaceDraft(startComposerId)
        targetId = created.id
        current.setWorkspacePending(profileId, created.id, true)
        beforeSwitch?.(created.id)
        current.switchToThread(created.id)
      }
    })
    if (!threadId) return null
    // Bound to the thread as it was made, else as it was shown at the start (the empty thread this send reuses).
    const basis = made ?? (!creates && thread?.id === threadId ? thread : undefined)
    if (bind && basis?.node) {
      // One on another computer is made there with neither the model nor the mode picked for the chat (nor the last
      // picks shown for it): they are set now.
      const expect = await remoteExpectation(basis, { ...workspace, ...lastPicks, ...(workspace.model ? { model: workspace.model } : {}), ...(workspace.permissionMode ? { permissionMode: workspace.permissionMode } : {}) }, stillVisible)
      return expect === null ? null : { threadId, expect }
    }
    // An empty thread reused for the chat was made before the last picks it shows: what it lacks of them is set now.
    let bound = basis
    if (bind && basis && !made) {
      const missing = { ...(!basis.modelOverride && lastPicks.model ? { model: lastPicks.model } : {}), ...(!basis.permissionMode && lastPicks.permissionMode ? { permissionMode: lastPicks.permissionMode } : {}) }
      if (needsSetup(missing)) {
        const updated = await withSetup(basis, missing, stillVisible)
        if (!updated) return null
        bound = updated
      }
    }
    const expect = bind && bound ? expectationOf(bound, defaultMode) : undefined
    return { threadId, ...(expect ? { expect } : {}) }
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
  // Selecting a thread resets loading, so it is set only once the thread is chosen.
  const store = requireActiveProfile(profileId)
  store.setLoading(true)
  // Promote drafts immediately so switching away mid-title still lists the thread.
  const current = store.threads.find((t) => t.id === activeThreadId)
  if (current && !current.startedAt) {
    store.upsertThread({
      ...current,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    })
  }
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
    if (result.queued) {
      const stillActive = await window.mousse.orchestrator.isTurnActive(activeThreadId)
      settleLoading(profileId, activeThreadId, stillActive)
      return
    }
    const stillActive = await window.mousse.orchestrator.isTurnActive(activeThreadId)
    settleLoading(profileId, activeThreadId, stillActive)
  } catch (error) {
    requireActiveProfile(profileId)
    const stillActive = await window.mousse.orchestrator
      .isTurnActive(activeThreadId)
      .catch(() => true)
    settleLoading(profileId, activeThreadId, stillActive)
    // Settings changed since they were shown: the thread is read again, so the composer shows what it really runs.
    const refusal = boundSendRefusal(error, Boolean(prepared.expect))
    if (refusal) void window.mousse.threads.get(activeThreadId).then((thread) => { if (thread) useAppStore.getState().upsertThread(thread) }).catch(() => undefined)
    throw new Error(refusal ?? 'Failed to send message.')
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
  const workspace = composerWorkspaceFor(store.composerWorkspaceDrafts[composerKeyOf(store)], shown, store.projects)
  const node = workspace.node
  const projectId = action.projectId ? workspace.projectId : undefined
  if (action.projectId && !projectId) throw new Error('Open a thread in this project to run the action.')
  store.setLoading(true)
  try {
    const thread = await window.mousse.threads.createAndSelect(action.label.slice(0, 60), projectId, node ? { node } : projectId ? { rememberedChoices: true } : undefined)
    const current = requireActiveProfile(profileId)
    // createAndSelect broadcasts selection; mirror it locally for instant feedback.
    current.switchToThread(thread.id)
    const result = await window.mousse.orchestrator.sendToThread(thread.id, { content: trimmed, mode, await: 'ack' })
    if (result.error && result.requestAcknowledged === false) throw result.error
    requireActiveProfile(profileId)
    const stillActive = await window.mousse.orchestrator
      .isTurnActive(thread.id)
      .catch(() => true)
    settleLoading(profileId, thread.id, stillActive)
  } catch {
    const shownThread = requireActiveProfile(profileId).activeThreadId
    const stillActive = await window.mousse.orchestrator
      .isTurnActive(shownThread ?? undefined)
      .catch(() => false)
    settleLoading(profileId, shownThread, stillActive)
    throw new Error('Failed to create chat / send message.')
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

export async function executeQuickAction(action: QuickAction, profileId: string): Promise<void> {
  if (action.projectId) {
    const store = requireActiveProfile(profileId)
    const thread = store.threads.find((entry) => entry.id === store.activeThreadId)
    const draft = store.composerWorkspaceDrafts[composerKeyOf(store)]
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

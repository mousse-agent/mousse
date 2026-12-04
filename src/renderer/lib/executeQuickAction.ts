import { projectGroupIds } from '../../shared/projectGroups'
import type { QuickAction } from './quickActions'
import { useAppStore } from '../stores/appStore'
import { composerThreadActions } from './composerThreadActions'
import { prepareComposerThread } from './createComposerThread'
import { holdNewChat } from './pendingThreadRows'
import { normalizePermissionMode } from '../../shared/permissionMode'
import type { SendExpectation, Thread } from '../../shared/types'
import { composerCreatesThread } from './createComposerThread'
import { newThreadPickFor } from './newThreadPicks'
import { composerWorkspaceFor, isNewEmptyThread, isWorkspacePending, localWorkspaceFor, rememberedChoiceOf, type ComposerWorkspace } from './newThread'
import { boundSendRefusal, needsSetup, sameModel, sendIsFirst, setupRefusalLine, type ThreadSetup } from './threadSetup'
import { computerComposerOptions, readComputerModels } from './computerModels'
import { remotePermissionView } from './remoteComputers'
import { UNKNOWN_COMPUTER_NAME, useComputersStore } from './computers'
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
  const computer = useComputersStore.getState().byNode[node]?.name ?? UNKNOWN_COMPUTER_NAME
  let thread = basis
  if (typeof thread.settingsRevision !== 'number') {
    const fresh = await window.mousse.threads.get(basis.id).catch(() => null)
    if (!stillVisible()) return null
    if (!fresh || typeof fresh.settingsRevision !== 'number') throw new SetupRefusedError(setupRefusalLine(fresh ? 'computer_outdated' : 'failed', computer))
    thread = fresh
  }
  const setup: ThreadSetup = {
    ...(workspace.model && !sameModel(thread.modelOverride, workspace.model) ? { model: workspace.model } : {}),
    ...(workspace.permissionMode && thread.permissionMode !== workspace.permissionMode ? { permissionMode: workspace.permissionMode } : {})
  }
  if (needsSetup(setup)) {
    const result = await window.mousse.threads.applySettings(thread.id, setup, thread.settingsRevision!)
    if (result.thread) useAppStore.getState().upsertThread(result.thread)
    if (!stillVisible()) return null
    if (!result.ok || typeof result.thread?.settingsRevision !== 'number') throw new SetupRefusedError(setupRefusalLine(result.ok ? 'computer_outdated' : result.code, computer))
    thread = result.thread
  }
  const permission = (computerComposerOptions(node) ?? await readComputerModels(node).catch(() => undefined))?.permission
  if (!stillVisible()) return null
  return {
    permissionMode: remotePermissionView({ threadMode: thread.permissionMode, permission }).mode,
    ...(thread.modelOverride ? { model: thread.modelOverride } : {}),
    settingsRevision: thread.settingsRevision!
  }
}

/**
 * `threadForSend` with what the first turn of a new chat is bound to. A thread it makes is made with what was picked for
 * the chat (its draft's model and mode), else its project's remembered choices, else the profile's default mode, as the
 * composer shows them; the send then runs only on what that thread was made with.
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
    return current.profileId === profileId && current.activeThreadId === targetId
  }
  try {
    // A message goes where the chat runs: a new chat for another computer is made there. A terminal is opened here.
    const draft = store.composerWorkspaceDrafts[startId ?? '__blank__']
    const workspace = bind ? composerWorkspaceFor(draft, thread, store.projects) : localWorkspaceFor(draft, thread, store.projects)
    const defaultMode = bind ? normalizePermissionMode((await window.mousse.settings.get()).permissions?.defaultMode) : undefined
    if (!stillVisible()) return null
    const creates = composerCreatesThread(thread, workspace)
    // As the composer shows it: picked, else the project's, else the last picked for that computer (unless the project
    // follows the profile's setting), else the profile's default.
    const followsProfile = store.projects.find((project) => project.id === workspace.projectId)?.threadDefaults?.permissionMode === null
    const lastPicked = followsProfile ? undefined : newThreadPickFor(store.newThreadPicks, workspace.node).permissionMode
    const permissionMode = workspace.permissionMode ?? rememberedChoiceOf(store.projects, workspace.projectId)?.permissionMode ?? lastPicked ?? defaultMode
    let made: Thread | undefined
    const threadId = await prepareComposerThread({
      thread,
      workspace,
      // A thread made for a message is listed at once; one made for a terminal stays an unlisted draft.
      started: bind,
      ...composerThreadActions(),
      ...(bind ? {
        shown: { ...(permissionMode ? { permissionMode } : {}), ...(workspace.model ? { model: workspace.model } : {}) },
        picked: [...(workspace.model ? ['model' as const] : []), ...(workspace.permissionMode ? ['permissionMode' as const] : [])],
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
    if (bind && basis?.node) {
      // One on another computer is made there with neither the model nor the mode picked for the chat: they are set now.
      const expect = await remoteExpectation(basis, workspace, stillVisible)
      return expect === null ? null : { threadId, expect }
    }
    const expect = bind && basis ? expectationOf(basis, defaultMode) : undefined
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
  const workspace = composerWorkspaceFor(store.composerWorkspaceDrafts[store.activeThreadId ?? '__blank__'], shown, store.projects)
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

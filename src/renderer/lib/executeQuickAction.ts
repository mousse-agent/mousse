import { projectGroupIds } from '../../shared/projectGroups'
import type { QuickAction } from './quickActions'
import { flushComposerDrafts, useAppStore } from '../stores/appStore'
import { SetupRefusedError, threadOnModel } from './createComposerThread'
import { discardNewChat, firstMessageOver, lineUp, makeNewChat, newChatIds, newChatTarget, startedChat, withWordsBack } from './newChatSends'
import { isUnmadeChat, type NewChat } from './newChats'
import { showNoThread } from './threadActions'
import { isOutcomeUncertain, nextChanceOn, sendAccepted, settleUncertainSend } from './uncertainSend'
import { parseQualifiedId } from '../../shared/threadRef'
import { normalizePermissionMode, type PermissionMode } from '../../shared/permissionMode'
import { listingServes, type ModelOverride } from '../../shared/providerInstances'
import type { ChatMessage, ChatMode, SendExpectation, Thread } from '../../shared/types'
import { pickerListsModel, pickerProviders, projectScope, scopeKey, useProviderSnapshotsStore, type PickerProvider } from './providerSnapshots'
import { newThreadPickFor } from './newThreadPicks'
import { composerWorkspaceFor, isNewEmptyThread, newThreadWorktree, rememberedChoiceOf, type ComposerWorkspace } from './newThread'
import { boundSendRefusal, errorCodeOf, sameModel, sendIsFirst } from './threadSetup'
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

/** The new chat on screen while its own first message is on its way: nothing else may start in it. */
function requireFreeChat({ activeThreadId, newChats }: ReturnType<typeof useAppStore.getState>): void {
  if (activeThreadId && newChats[activeThreadId]?.sending) throw new WorkspaceBusyError()
}

/** Puts `chat` on screen: the new chat shown until now becomes it, or it opens `beside` that one. */
function openNewChat(chat: NewChat, message?: ChatMessage, beside = false): void {
  const { activeThreadId: from, startNewChat } = useAppStore.getState()
  startNewChat(chat, message, beside)
  if (chat.thread.id === from) return
  showNoThread()
  if (from && !beside) discardNewChat(from)
}

/**
 * The thread a terminal of the new chat on screen opens in: that chat, made as its composer shows it, on the profile's
 * defaults and not listed, as nothing is sent to it. `beforeSwitch` runs just before the chat takes another id. Null
 * when it was left meanwhile.
 */
export async function threadForTerminal(profileId: string, beforeSwitch: (threadId: string) => void): Promise<string | null> {
  const store = requireActiveProfile(profileId)
  requireFreeChat(store)
  const { activeThreadId: from, threads, projects } = store
  const workspace = composerWorkspaceFor(store.composerWorkspaceDrafts[from ?? '__blank__'], threads.find((entry) => entry.id === from), projects)
  const { sending: _nothingSent, ...chat } = startedChat({ target: await newChatTarget(workspace), text: '', threads, workspace })
  const { id } = chat.thread
  if (id !== from) {
    beforeSwitch(id)
    openNewChat(chat)
  }
  await makeNewChat(chat, workspace, {})
  const now = useAppStore.getState()
  return now.profileId === profileId && now.activeThreadId === id ? id : null
}

/**
 * What the first message of a chat runs on (`expect`), as the composer's Send binds it: the thread's model, and the
 * mode this message chooses for it: the one picked for the chat, else the thread's own, else the last picked, else the
 * default of the computer that runs it, held to what the model has.
 * `model` is given to the thread first, only on the revision last read. A refusal sends nothing (`SetupRefusedError`).
 */
async function firstExpectation(basis: Thread, wanted: { model?: ModelOverride; pickedMode?: PermissionMode; lastMode?: PermissionMode } = {}): Promise<SendExpectation> {
  const defaultMode = (await window.mousse.settings.get()).permissions?.defaultMode
  const node = basis.node as NodeId | undefined
  const permission = node ? (computerComposerOptions(node) ?? await readComputerModels(node).catch(() => undefined))?.permission : undefined
  const computer = node ? useComputersStore.getState().byNode[node]?.name ?? UNKNOWN_COMPUTER_NAME : 'this computer'
  const thread = wanted.model && !sameModel(basis.modelOverride, wanted.model) ? await threadOnModel(basis, wanted.model, computer) : basis
  const mode = wanted.pickedMode ?? thread.permissionMode ?? wanted.lastMode
  const shown = node ? remotePermissionMode(mode, permission) : mode ?? normalizePermissionMode(defaultMode)
  const model = thread.modelOverride
  return {
    permissionMode: modeOnModel(shown, model && listedProviders(node, thread.projectId).find((entry) => listingServes(entry, model))),
    ...(model ? { model } : {}),
    ...(typeof thread.settingsRevision === 'number' ? { settingsRevision: thread.settingsRevision } : {})
  }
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

/** Sends a quick action's message, and answers once it is accepted or queued, not when its turn ends: the run belongs to the click. */
async function sendMessage(threadId: string, content: string, mode: ChatMode, expect?: SendExpectation): Promise<void> {
  const requestId = crypto.randomUUID()
  const { profileId } = useAppStore.getState()
  try {
    const result = await window.mousse.orchestrator.sendToThread(threadId, { requestId, content, mode, ...(expect ? { expect } : {}), await: 'ack' })
    // A send the daemon refused ran nothing (a bound one whose thread's settings changed meanwhile, among others).
    if (result.error && result.requestAcknowledged === false) throw result.error
  } catch (error) {
    if ((isOutcomeUncertain(error) || errorCodeOf(error) === 'workspace_connection_lost') && await settleUncertainSend({
      refresh: () => Promise.resolve(),
      arrived: () => sendAccepted(threadId, requestId),
      dropOptimistic: () => undefined,
      again: (attempt) => nextChanceOn(parseQualifiedId(threadId)?.node, attempt).then(() => useAppStore.getState().profileId === profileId)
    }) === 'arrived') return
    // Settings changed since they were shown: the thread is read again, so the composer shows what it really runs.
    if (boundSendRefusal(error, Boolean(expect))) void window.mousse.threads.get(threadId).then((thread) => { if (thread) useAppStore.getState().upsertThread(thread) }).catch(() => undefined)
    throw error
  }
}

/**
 * Sends the first message of a new chat, as the composer's Send does (`newChatSends.ts`): the chat is on screen from the
 * click, is made once, and gets the message also when another one is opened meanwhile. Not sent, it is in that chat's
 * box. It runs on what was picked for the chat, else its project's remembered choices, else the last picks, else the
 * default mode, as the composer shows them. `name`: a chat of its own by that name, beside the one on screen.
 */
async function sendInNewChat(content: string, profileId: string, workspace: ComposerWorkspace, name?: string): Promise<void> {
  flushComposerDrafts()
  const target = name === undefined ? await newChatTarget(workspace) : await newChatIds(workspace.node)
  const store = requireActiveProfile(profileId)
  const { activeThreadId, chatMode, composerDrafts, threads } = store
  const lastPicks = lastPicksFor(store, workspace)
  const model = workspace.model ?? lastPicks.model
  const chat = startedChat({ target, text: name ?? content, threads, workspace, model, permissionMode: workspace.permissionMode ??
    ('reused' in target ? target.reused : rememberedChoiceOf(store.projects, workspace.projectId))?.permissionMode ?? lastPicks.permissionMode })
  const { id } = chat.thread
  const sentAt = performance.now()
  const message = { id: `optimistic:${crypto.randomUUID()}`, role: 'user' as const, content, timestamp: chat.sending!.startedAt! }
  // The same words back in the box from a run that failed are the ones sent now.
  if (name === undefined && composerDrafts[activeThreadId ?? '__blank__'] === content) store.clearComposerDraft(activeThreadId)
  openNewChat(chat, message, name !== undefined)
  const finishPrompt = store.beginPromptSend(profileId, id)
  const line = lineUp(profileId, id, content, [], () => {
    const state = useAppStore.getState()
    if (state.profileId !== profileId) return
    state.dropMessage(id, message.id)
    state.setComposerDraft(id, withWordsBack(id, sentAt, content, state.composerDrafts[id] ?? ''))
    firstMessageOver(id, false)
  })
  try {
    const prepared = await makeNewChat(chat, workspace, {
      started: true, name, shown: model ? { model } : {}, picked: workspace.model ? ['model'] : [], rememberedChoices: true
    })
    // The empty thread is bound as it was shown at the click. It was made before the model shown: one of this computer
    // lacks only a last pick, since a model picked for the chat makes a new thread.
    const basis = chat.made ? chat.thread : prepared
    const expect = await firstExpectation(basis, {
      model: chat.made && !basis.node && basis.modelOverride ? undefined : model, pickedMode: workspace.permissionMode, lastMode: lastPicks.permissionMode
    })
    // Stopped, discarded or left with its profile before it went: its words are where that put them.
    if (!line.go()) return
    await sendMessage(id, content, chatMode, expect)
    line.taken()
    firstMessageOver(id, true)
    useAppStore.getState().markMessageTaken(id, message.id)
  } catch (error) {
    line.back()
    throw error
  } finally {
    finishPrompt()
  }
}

/** Type 1: send the payload in the current chat (queues when a turn is active). */
async function executeSendInCurrentChat(content: string, profileId: string): Promise<void> {
  const store = requireActiveProfile(profileId)
  requireFreeChat(store)
  const id = store.activeThreadId
  const thread = store.threads.find((entry) => entry.id === id)
  if (isNewEmptyThread(id, thread, store.messages.length))
    return sendInNewChat(content, profileId, composerWorkspaceFor(store.composerWorkspaceDrafts[id ?? '__blank__'], thread, store.projects))
  if (!id) return
  const finishPrompt = store.beginPromptSend(profileId, id)
  try {
    // A thread made for its first message and still without one is bound like a new chat's first send
    // (`Thread.firstSendPending`), whichever route reaches it; with a turn under way it is not the first, and queues.
    const expect = thread && sendIsFirst(thread, store.turnStates[id]?.phase, store.threadActivity[id]) ? await firstExpectation(thread) : undefined
    requireActiveProfile(profileId)
    await sendMessage(id, content, store.chatMode, expect)
  } finally {
    finishPrompt()
  }
}

/** Type 2: create a new chat, select it, then send the payload there: on the computer the chat shown runs on. */
async function executeSendInNewChat(action: QuickAction, content: string, profileId: string): Promise<void> {
  const store = requireActiveProfile(profileId)
  const shown = store.threads.find((entry) => entry.id === store.activeThreadId)
  const { node, projectId: shownProject } = composerWorkspaceFor(store.composerWorkspaceDrafts[store.activeThreadId ?? '__blank__'], shown, store.projects)
  const projectId = action.projectId ? shownProject : undefined
  await sendInNewChat(content, profileId, { projectId, worktreeEnabled: Boolean(projectId && newThreadWorktree(store.projects, projectId)), ...(node ? { node } : {}) }, action.label.slice(0, 60))
}

/** Sends the payload with `send`, and words what went wrong for the action's row. */
async function executeSend(action: QuickAction, profileId: string, send: (content: string) => Promise<void>, failed: string): Promise<void> {
  const content = action.payload.trim()
  if (!content) return
  try {
    await send(content)
    requireActiveProfile(profileId)
  } catch (error) {
    // The settings picked for a new chat on another computer could not be set there: its line says what to do.
    if (error instanceof WorkspaceBusyError || error instanceof SetupRefusedError) throw error
    requireActiveProfile(profileId)
    throw new Error(boundSendRefusal(error, true) ?? failed)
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
    if (action.kind === 'bash' && workspace.node && (thread?.node !== workspace.node || thread.projectId !== checkout || isUnmadeChat(store, thread.id))) {
      throw new Error('Start the thread on that computer before running a command.')
    }
    const groups = projectGroupIds(store.projects)
    if (!checkout || (groups.get(checkout) ?? checkout) !== (groups.get(action.projectId) ?? action.projectId)) {
      throw new Error('Open a thread in this project to run the action.')
    }
  }
  if (action.kind === 'bash') return executeBashInNewTerminal(action, profileId)
  if (action.kind === 'send-new-chat') return executeSend(action, profileId, (content) => executeSendInNewChat(action, content, profileId), 'Failed to create chat / send message.')
  return executeSend(action, profileId, (content) => executeSendInCurrentChat(content, profileId), 'Failed to send message.')
}

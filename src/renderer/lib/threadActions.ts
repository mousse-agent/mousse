import type { StartPullRequestThreadInput } from '../../shared/pullRequests'
import type { NodeId } from '../../shared/net'
import { isQualifiedId } from '../../shared/threadRef'
import { expiryPresetMs } from '../../shared/threadExpiry'
import { cannotRunOn } from './cannotRun'
import { groupProjects, newThreadCheckout } from './projectGroups'
import { composerWorkspaceFor, newThreadWorktree, rememberedChoiceOf, workspacePendingKey, workspaceWithPrivate, type ComposerWorkspace } from './newThread'
import { openSubagentParentRow, rollUpActivities, visibleThreads } from '../../shared/threadLineage'
import { findUnstartedThread, isThreadStarted } from '../../shared/threadTitle'
import { isTurnActivePhase, type NewThreadChoice, type Project, type Thread } from '../../shared/types'
import { confirmNavigation } from '../services/navigationGuards'
import { flushComposerDrafts, useAppStore, type ComposerDraftMove } from '../stores/appStore'
import type { ThreadListTab } from '../stores/sidebarTabFollow'
import { orderedThreadIds, threadAfterArchive } from './threadOrder'
import { afterNextPaint, newChatHeld, newChatReleased, startingThreadIds } from './pendingThreadRows'
import { runWithToast } from './actionToast'
import { showProjectInSidebar } from './sidebarReveal'
import { markPendingArchive } from './archiveMotion'
import { isArchiveRefusal, type ArchiveBlocker } from '../../shared/archiveBlockers'
import { showToast } from '../components/ui/Toast'
import { archiveBlockerItems } from './archiveBlockers'
import { loadProviderSnapshots, pickerListsModel, pickerProviders, projectScope, scopeKey, useProviderSnapshotsStore } from './providerSnapshots'
import { holdModelPick, isSupersededModelPick, modelPickSaved, settleModelPick, withSavedModel } from './modelPicks'
import { errorMessage } from './errorText'
import { computerFailureKind } from '../../shared/bridge/computerErrors'
import type { ModelOverride } from '../../shared/providerInstances'

/**
 * How long a thread being opened waits for its view before it is shown without it. The service answers a thread's
 * newest page in a few milliseconds, but a busy computer can take a few hundred before main and this window get to
 * it; a thread on another computer can take seconds, and then shows waiting for its messages.
 */
export const OPEN_THREAD_HOLD_MS = 1000

/**
 * How long a thread may take to show before its row and the title say it is opening. A thread of another computer
 * with nothing here is shown then, waiting for its messages, rather than held for `OPEN_THREAD_HOLD_MS`: its view
 * often takes seconds.
 */
export const OPENING_CUE_MS = 150

const modelSaves = new Map<string, Promise<boolean>>()

function modelSaveKey(profileId: string, threadId: string): string {
  return `${profileId}\u0000${threadId}`
}

/** A send must reach the service after picks already made for this thread. */
export async function waitForThreadModelSave(profileId: string, threadId: string): Promise<boolean> {
  const key = modelSaveKey(profileId, threadId)
  let pending = modelSaves.get(key)
  while (pending) {
    const saved = await pending
    const next = modelSaves.get(key)
    if (!next || pending === next) return saved
    pending = next
  }
  return true
}

/** Applies the saved model to the current row, keeping newer metadata and this computer's routing fields. */
export function storeSavedModel(threadId: string, saved: Thread): void {
  const store = useAppStore.getState()
  const row = store.threads.find((entry) => entry.id === threadId)
  store.upsertThread(row ? withSavedModel(row, saved) : saved)
}

/** Both composers save in pick order per thread, even if the person moves the thread between panes. */
export function saveThreadModel(threadId: string, override: NonNullable<Thread['modelOverride']>, onError: (error: unknown) => void): Promise<boolean> {
  const store = useAppStore.getState()
  const current = store.threads.find((thread) => thread.id === threadId)
  const ticket = current ? holdModelPick(current, override) : null
  if (current) store.upsertThread({ ...current, modelOverride: override, updatedAt: new Date().toISOString() })

  const key = modelSaveKey(store.profileId, threadId)
  const saves = modelSaves.get(key) ?? Promise.resolve(true)
  const saved = saves.then(async () => {
    if (ticket !== null && isSupersededModelPick(threadId, ticket)) return true
    try {
      if (useAppStore.getState().profileId !== store.profileId) return false
      const updated = await window.mousse.threads.setModel(threadId, override)
      if (useAppStore.getState().profileId !== store.profileId) return false
      modelPickSaved(threadId, updated ?? undefined)
      const latest = ticket === null || settleModelPick(threadId, ticket).latest
      if (latest && updated) storeSavedModel(threadId, updated)
      return true
    } catch (error) {
      const result = ticket === null ? null : settleModelPick(threadId, ticket)
      if (result?.latest === false || useAppStore.getState().profileId !== store.profileId) return false
      const now = useAppStore.getState()
      const row = now.threads.find((thread) => thread.id === threadId)
      if (result?.baseline && row) now.upsertThread({ ...row, modelOverride: result.baseline.modelOverride })
      onError(error)
      return false
    } finally {
      if (ticket !== null) settleModelPick(threadId, ticket)
    }
  }).finally(() => {
    if (modelSaves.get(key) === saved) modelSaves.delete(key)
  })
  modelSaves.set(key, saved)
  return saved
}

/**
 * Opens a thread in the main workspace after the navigation guards agree. `reveal` shows that thread list in the sidebar
 * for now, in the same update as the switch out of Chats, so the saved list view (`lastThreadListView`) stays as it is.
 * `newChat`: the thread is the empty one a new chat opens, so its message box takes focus.
 */
export async function selectThread(threadId: string, options?: { reveal?: ThreadListTab; newChat?: boolean }): Promise<void> {
  if (!await confirmNavigation()) return
  // A page opened from the rail covers the workspace; the thread has to be visible.
  useAppStore.setState((state) => ({
    sidebarMode: 'projects',
    scheduledOpen: false,
    usageOpen: false,
    ...(options?.newChat ? { newChatFocusKey: state.newChatFocusKey + 1 } : {}),
    ...(options?.reveal ? { threadsSidebarView: options.reveal } : {})
  }))
  await openAndSelect(threadId)
}

/**
 * Shows a thread and asks main to select it. Its row shows as chosen at once. A cached thread shows with its messages
 * once that frame has been drawn; a started one with nothing cached stays held until its view arrives
 * (`openThreadWhenReady`), so it never shows without them. `keepWorkspace`: Chats stays on screen (a bot's thread in its pane).
 */
export async function openAndSelect(threadId: string, options?: { keepWorkspace?: boolean }): Promise<void> {
  const store = useAppStore.getState()
  if (threadId === store.activeThreadId && !store.openingThreadId && !store.transcriptPending) {
    const thread = store.threads.find((entry) => entry.id === threadId)
    // A failed read can leave the row selected with an empty transcript. Opening it again asks the service again.
    if (store.messages.length > 0 || (thread && !isThreadStarted(thread))) return
  }
  const opening = store.openThreadWhenReady(threadId, options)
  await selectOrSettle(threadId, opening)
}

let selectionRequest = 0

/**
 * Asks main to select a thread the store already switched to (or holds, `opening`). A failed select sends no view, so
 * the chat stops waiting for one and says it could not be read. A thread still opening after `OPENING_CUE_MS` gets its
 * cue. Every timer belongs to this selection: a later one, even of the same thread, makes them do nothing.
 */
export async function selectOrSettle(threadId: string, opening: 'cached' | 'held' | false = false): Promise<void> {
  const request = ++selectionRequest
  const current = () => selectionRequest === request
  if (opening === 'held') {
    const hold = isQualifiedId(threadId) ? OPENING_CUE_MS : OPEN_THREAD_HOLD_MS
    setTimeout(() => { if (current()) useAppStore.getState().showOpeningThread(threadId) }, hold)
  }
  if (opening === 'cached') void afterNextPaint().then(() => { if (current()) useAppStore.getState().showOpeningThread(threadId, true) })
  // Set only while it is still opening then: a thread that showed sooner gets no cue.
  else setTimeout(() => { if (current()) useAppStore.getState().showOpeningCue(threadId) }, OPENING_CUE_MS)
  const { profileId } = useAppStore.getState()
  try {
    await window.mousse.threads.select(threadId)
  } catch (error) {
    const store = useAppStore.getState()
    if (selectionRequest === request && store.profileId === profileId) store.settleTranscript(threadId, errorMessage(error), computerFailureKind(error))
    throw error
  }
}

/**
 * Reads a thread whose transcript could not be read again (the chat's Retry), waiting for it as when it was opened.
 * Nothing happens while another thread is being opened: selecting this one again would cancel that newer choice.
 */
export async function retryOpenThread(threadId: string): Promise<void> {
  if (!useAppStore.getState().retryTranscript(threadId)) return
  await selectOrSettle(threadId)
}

/**
 * Opens the newest empty thread with nothing typed in it, or creates one, and selects it, where the last new thread
 * was picked to run: its project (`lastNewThreadProjectId`, on this computer or another) while it is still listed, else
 * the computer picked with no project (`lastNewThreadNode`) while that computer lists its projects here. The sidebar
 * stays on its tab. A private draft is never reused for it. A computer that does not let this one work there any more
 * is passed over: the project opens on another one that has it, else the chat opens here with none.
 */
export async function createAndSelectThread(): Promise<void> {
  const store = useAppStore.getState()
  const remembered = store.lastNewThreadProjectId
  const last = store.projects.find((project) => project.id === remembered)
  const project = last && cannotRunOn(last.node) ? checkoutElsewhere(last, store.projects, store.threads) : last
  if (project) {
    await createAndSelectProjectThread(project.id)
    return
  }
  const node = store.lastNewThreadNode
  if (!remembered && node && !cannotRunOn(node) && store.projects.some((project) => project.node === node)) {
    await openRemoteNoProjectDraft(node as NodeId)
    return
  }
  await openNoProjectThread()
}

/** The checkout a new thread in the same project as `project` starts in now. */
function checkoutElsewhere(project: Project, projects: readonly Project[], threads: readonly Thread[]): Project | undefined {
  const { groups, groupOf } = groupProjects(projects)
  const group = groups.find((entry) => entry.id === groupOf.get(project.id))
  return group && newThreadCheckout(group, threads)
}

/** The New thread picker's "No project": a thread on this computer without a project, remembered for the next new thread. */
export async function createAndSelectNoProjectThread(): Promise<void> {
  const store = useAppStore.getState()
  store.setLastNewThreadProjectId(null)
  store.setLastNewThreadNode(null)
  await openNoProjectThread()
}

/** A new chat with no project on another computer: an empty draft here whose composer runs there. */
async function openRemoteNoProjectDraft(node: NodeId): Promise<void> {
  const store = useAppStore.getState()
  const workspace = { node, worktreeEnabled: false }
  const thread = findUnstartedThread(draftCandidates(store).filter((entry) => !entry.localOnly && !entry.node))
  if (!thread) return openComposerDraft(workspace, () => window.mousse.threads.create())
  store.setComposerWorkspaceDraft(thread.id, workspace)
  await selectThread(thread.id, { newChat: true })
}

/**
 * Quick chat: a thread with no project, so no Git, on the model the person used last. It is an ordinary thread (it can
 * read and message other threads), and it leaves where the next New thread goes as it was. An empty thread with no
 * project is opened again only while it is on that model; otherwise (or before that model is known here) a new one is
 * made, which the service starts on it.
 */
export async function createAndSelectQuickChat(): Promise<void> {
  // The model its composer would send on (a pick not yet saved wins), and only a draft still set to run here with no
  // project: one whose composer picked a project or another computer is left as it is.
  const { composerWorkspaceDrafts, lastUsedModel } = useAppStore.getState()
  await openNoProjectThread((thread) => {
    const staged = composerWorkspaceDrafts[thread.id]
    return lastUsedModel !== undefined && !staged?.projectId && !staged?.node && sameModel(staged?.model ?? thread.modelOverride, lastUsedModel ?? undefined)
  })
}

function sameModel(a: ModelOverride | undefined, b: ModelOverride | undefined): boolean {
  return (a?.instanceId ?? '') === (b?.instanceId ?? '') && (a?.model ?? '') === (b?.model ?? '') && (a?.effort ?? '') === (b?.effort ?? '')
}

async function openNoProjectThread(reusable: (thread: Thread) => boolean = () => true): Promise<void> {
  const store = useAppStore.getState()
  const thread = findUnstartedThread(draftCandidates(store).filter((entry) => !entry.localOnly && reusable(entry)))
  if (thread) {
    // An empty thread whose new chat was set to run on another computer, or in a project, runs here with none again.
    const draft = store.composerWorkspaceDrafts[thread.id]
    if (draft?.node || draft?.projectId) store.setComposerWorkspaceDraft(thread.id, { worktreeEnabled: false })
    return selectThread(thread.id, { newChat: true })
  }
  await openComposerDraft({ worktreeEnabled: false }, () => window.mousse.threads.create())
}

interface OpeningComposerDraft {
  token: symbol
  profileId: string
  workspace: ComposerWorkspace
  created: Promise<Thread>
  /** The key its draft is kept under while a new chat for another place shows. */
  aside?: string
}

/** The new chats whose threads are being made: the blank one on screen, and those kept aside. */
const openingDrafts = new Set<OpeningComposerDraft>()

/** A draft kept aside is found again by its own workspace, also after a create that failed or a restart. */
const ASIDE_PREFIX = '__blank__:'

function samePlace(a: ComposerWorkspace, b: ComposerWorkspace): boolean {
  return a.projectId === b.projectId && a.node === b.node && Boolean(a.localOnly) === Boolean(b.localOnly)
}

/** A local first Send can use the thread this composer is already making. A different placement needs its own thread. */
export function openingThreadForSend(profileId: string, workspace: ComposerWorkspace): Promise<Thread> | undefined {
  const shown = useAppStore.getState().openingComposerDraft?.token
  const draft = [...openingDrafts].find((entry) => entry.token === shown)
  if (!draft || draft.profileId !== profileId ||
    workspace.node || Boolean(workspace.localOnly) !== Boolean(draft.workspace.localOnly) || workspace.model || workspace.permissionMode ||
    (workspace.worktreeEnabled && workspace.baseBranch) ||
    draft.workspace.node || draft.workspace.projectId !== workspace.projectId) return undefined
  return draft.created
}

/**
 * Tells main the window shows the blank new-chat composer: the thread it showed is let go there (`threads.focus`), as
 * when another thread is selected, so an incognito chat it showed is deleted. Nothing waits for it.
 */
function showNoThread(): void {
  try {
    void window.mousse.threads.showNone?.()?.catch(() => undefined)
  } catch {
    // What the window shows does not depend on it.
  }
}

/**
 * Shows the blank new chat for a place at once. A blank chat for another place is kept aside with its text, files and
 * picks, and comes back with the next press for its place, or goes to its own thread once that is made. Returns the
 * chat, with `created` when its thread is being made already.
 */
function showBlankChat(profileId: string, workspace: ComposerWorkspace): Omit<OpeningComposerDraft, 'created'> & Partial<OpeningComposerDraft> {
  flushComposerDrafts()
  const store = useAppStore.getState()
  const drafts = store.composerWorkspaceDrafts
  const blank = drafts.__blank__
  const openings = [...openingDrafts].filter((entry) => entry.profileId === profileId)
  const last = openings.find((entry) => entry.token === store.openingComposerDraft?.token)
  let opening = last
  let shown = blank ?? workspace
  const moves: ComposerDraftMove[] = []
  if (!blank || !samePlace(blank, workspace)) {
    if (blank) {
      const aside = `${ASIDE_PREFIX}${crypto.randomUUID()}`
      moves.push({ from: '__blank__', to: aside })
      if (last) last.aside = aside
    }
    const back = Object.keys(drafts).find((key) => key.startsWith(ASIDE_PREFIX) && samePlace(drafts[key], workspace))
    if (back) moves.push({ from: back, to: '__blank__' })
    opening = back ? openings.find((entry) => entry.aside === back) : undefined
    if (opening) opening.aside = undefined
    shown = back ? drafts[back] : workspace
  }
  const chat = opening ?? { token: Symbol(), profileId, workspace }
  store.showComposerDraft(chat.token, shown, moves)
  showNoThread()
  return chat
}

async function openComposerDraft(workspace: ComposerWorkspace, create: () => Promise<Thread>): Promise<void> {
  const original = useAppStore.getState()
  if (!await confirmNavigation()) return
  const store = useAppStore.getState()
  const { profileId } = store
  if (profileId !== original.profileId) return
  const held = newChatHeld(profileId, null) || store.workspacePending[workspacePendingKey(profileId, null)]
  const listedBefore = Boolean(workspace.projectId && store.projects.some((entry) => entry.id === workspace.projectId))
  const request = ++selectionRequest
  // While Send owns the blank new chat, this one waits for its thread and leaves that one as it is.
  const opening = held ? undefined : showBlankChat(profileId, workspace)
  if (opening?.created) return
  const created = create()
  if (opening) openingDrafts.add(Object.assign(opening, { created }))
  let thread: Thread
  try {
    thread = await created
  } catch (error) {
    const current = useAppStore.getState()
    if (current.profileId !== profileId) return
    const showingDraft = current.activeThreadId === null && current.openingThreadId === null && current.openingComposerDraft?.token === opening?.token
    if (opening ? showingDraft && !newChatHeld(profileId, null) : request === selectionRequest) throw error
    return
  } finally {
    if (opening) openingDrafts.delete(opening as OpeningComposerDraft)
  }
  const current = useAppStore.getState()
  if (current.profileId !== profileId || (listedBefore && !current.projects.some((entry) => entry.id === workspace.projectId))) return
  // The service may have pushed an equal or newer copy ahead of this reply.
  if (!current.threads.some((entry) => entry.id === thread.id)) current.upsertThread(thread)
  if (!opening) {
    if (request !== selectionRequest) return
    if (workspace.node) current.setComposerWorkspaceDraft(thread.id, workspace)
    await openAndSelect(thread.id)
    return
  }
  // Give Send the handoff while it is preparing. If it leaves the blank draft behind, keep its contents with the
  // empty thread even after navigation.
  const sending = opening.aside ? undefined : newChatReleased(profileId, null)
  if (sending) await sending
  flushComposerDrafts()
  const landed = useAppStore.getState()
  if (landed.profileId === profileId && landed.adoptComposerDraft(opening.token, thread.id, opening.aside)) await selectOrSettle(thread.id)
}

/** Opens the newest empty private draft (`Thread.localOnly`), or creates one on this computer, and selects it. */
export async function createAndSelectPrivateThread(): Promise<void> {
  const store = useAppStore.getState()
  // The command means private, with the private-chat expiry from Settings unless one was picked; a reused draft
  // may have had Private turned off in its composer.
  const defaultMs = store.privateThreadExpiry === 'never' ? undefined : expiryPresetMs(store.privateThreadExpiry)
  const privately = (base: ComposerWorkspace) => workspaceWithPrivate(base, true, store.projects.filter((entry) => !entry.node), defaultMs)
  const thread = findUnstartedThread(draftCandidates(store).filter((entry) => entry.localOnly && !entry.node))
  if (!thread) return openComposerDraft(privately({ worktreeEnabled: false }), () => window.mousse.threads.create(undefined, undefined, { localOnly: true }))
  const draft = store.composerWorkspaceDrafts[thread.id]
  if (!draft?.localOnly) store.setComposerWorkspaceDraft(thread.id, privately(draft ?? composerWorkspaceFor(undefined, thread, store.projects)))
  await selectThread(thread.id, { newChat: true })
}

/** `/new`: another chat with no project on the same computer, named when a title came with it. */
export async function startAnotherChat(title: string | undefined, node: NodeId | undefined): Promise<void> {
  await openComposerDraft({ worktreeEnabled: false, ...(node ? { node } : {}) }, () => window.mousse.threads.create(title, undefined, node ? { node } : undefined))
}

/**
 * Whether an empty thread already starts with what its project remembers (`Project.newThread`), so reusing it gives the
 * same new thread a fresh one would. A field the project never picked, or the thread leaves to the default, matches.
 */
export function matchesRememberedChoices(thread: Pick<Thread, 'modelOverride' | 'permissionMode' | 'worktreeEnabled'>, remembered: NewThreadChoice | undefined): boolean {
  if (!remembered) return true
  const model = remembered.model
  return (
    (remembered.permissionMode === undefined || thread.permissionMode === remembered.permissionMode) &&
    (thread.worktreeEnabled === undefined || remembered.worktreeEnabled === undefined || thread.worktreeEnabled === remembered.worktreeEnabled) &&
    (model === undefined || (thread.modelOverride?.instanceId === model.instanceId && thread.modelOverride?.model === model.model && (thread.modelOverride?.effort ?? '') === (model.effort ?? '')))
  )
}

/**
 * The remembered choices a new thread in `projectId` would really start with: a remembered model the picker does not list
 * (hidden, or its instance turned off) is left out, because a create falls back to the profile's default for it. A
 * listing not loaded yet is loaded first; one that still cannot be read says nothing about the model, so it is kept
 * (an empty thread on another model is not reused as if the remembered one were unusable).
 */
function usableRemembered(remembered: NewThreadChoice | undefined, projectId: string): NewThreadChoice | undefined {
  if (!remembered?.model) return remembered
  const scope = projectScope(projectId)
  const snapshots = useProviderSnapshotsStore.getState().scopes[scopeKey(scope)]?.snapshots
  // Navigation never waits for provider checks (a first listing can wait on them for half a minute): without a listing
  // yet the model is unknown, so it is kept, and the listing is fetched for next time.
  if (!snapshots) {
    void loadProviderSnapshots(scope).catch(() => undefined)
    return remembered
  }
  if (pickerListsModel(remembered.model, pickerProviders(snapshots, []))) return remembered
  const { model: _unusable, ...rest } = remembered
  return rest
}

/**
 * The threads New thread may open as an empty draft. Never one a send is starting or has started: a Send holding it
 * (`holdNewChat`), preparing it (`workspacePending`), listed as its pending row, or with a turn admitted. Each of those
 * is a thread of its own already, even before the service lists it started. Nor one whose composer holds unsent text:
 * that is a draft of its own, listed in the sidebar, and New thread gives a fresh chat beside it.
 */
function draftCandidates(store: ReturnType<typeof useAppStore.getState>): Thread[] {
  const { profileId, threads, workspacePending, turnStates, composerDrafts } = store
  const starting = startingThreadIds(profileId)
  return visibleThreads(threads).filter((entry) =>
    !composerDrafts[entry.id]?.trim() &&
    !starting.has(entry.id) &&
    !newChatHeld(profileId, entry.id) &&
    !workspacePending[workspacePendingKey(profileId, entry.id)] &&
    !isTurnActivePhase(turnStates[entry.id]?.phase ?? 'idle'))
}

/**
 * Opens the newest empty draft thread of a project, or creates one there with the project's remembered choices, and
 * selects it. An empty thread is reused only while it matches those choices; otherwise a new one is made with them
 * (setting them on the old one would also make its model the profile's last-used one). Where the project's computer
 * does not let this one work, it fails with the reason, as that computer would.
 */
export async function createAndSelectProjectThread(projectId: string): Promise<void> {
  // Decided from the store as it is now, with nothing awaited first.
  const store = useAppStore.getState()
  const project = store.projects.find((entry) => entry.id === projectId)
  const why = cannotRunOn(project?.node)
  if (why) throw Object.assign(new Error(why.reason), { details: { node: project?.node, reason: 'read_only' } })
  store.setLastNewThreadProjectId(projectId)
  store.setLastNewThreadNode(project?.node ?? null)
  if (project?.node) return openRemoteProjectDraft(projectId, project.node as NodeId)
  const empty = findUnstartedThread(draftCandidates(store).filter((entry) => !entry.localOnly), projectId)
  const remembered = usableRemembered(rememberedChoiceOf(store.projects, projectId), projectId)
  const followsProfileModel = project?.threadDefaults?.model === null
  const followsProfileCheckout = project?.threadDefaults?.worktreeEnabled === null
  const followsProfilePermissions = project?.threadDefaults?.permissionMode === null
  if (empty && !followsProfileModel && (!followsProfilePermissions || !empty.permissionMode) &&
      (!followsProfileCheckout || empty.worktreeEnabled === store.newThreadWorktree) &&
      matchesRememberedChoices(empty, remembered)) {
    // An empty thread whose new chat was set to run on a computer that no longer lets this one work there runs here again.
    if (cannotRunOn(store.composerWorkspaceDrafts[empty.id]?.node))
      store.setComposerWorkspaceDraft(empty.id, { projectId, worktreeEnabled: newThreadWorktree(store.projects, projectId) })
    return selectThread(empty.id, { newChat: true })
  }
  await openComposerDraft(
    { projectId, worktreeEnabled: newThreadWorktree(store.projects, projectId) },
    () => window.mousse.threads.create(undefined, projectId, { rememberedChoices: true })
  )
}

/**
 * A new chat in a project of another computer: an empty draft here whose composer runs on that computer, in that
 * project, as if both were picked in it. The thread is made there when its first message is sent.
 */
async function openRemoteProjectDraft(projectId: string, node: NodeId): Promise<void> {
  const store = useAppStore.getState()
  const workspace = { projectId, node, worktreeEnabled: newThreadWorktree(store.projects, projectId) }
  const thread = findUnstartedThread(draftCandidates(store).filter((entry) => !entry.localOnly && !entry.node))
  if (!thread) return openComposerDraft(workspace, () => window.mousse.threads.create())
  store.setComposerWorkspaceDraft(thread.id, workspace)
  await selectThread(thread.id, { newChat: true })
}

/**
 * Asks for a project folder, then opens a new thread in it. The project is listed at once, and an open sidebar shows
 * its group. Nothing happens when the picker is cancelled.
 */
export async function addProjectAndStartThread(): Promise<void> {
  const project = await window.mousse.projects.open()
  if (!project) return
  await listProjectAndStartThread(project)
}

/** A project just added (opened, cloned, made, or on another computer): listed at once, and a new thread opened in it. */
export async function listProjectAndStartThread(project: Project): Promise<void> {
  const store = useAppStore.getState()
  // The service also pushes the list, but that can come after the new thread is open.
  if (!store.projects.some((entry) => entry.id === project.id)) store.setProjects([...store.projects, project])
  if (store.threadsSidebarOpen) showProjectInSidebar(project.id)
  await createAndSelectProjectThread(project.id)
}

/** The open thread when it has a sidebar row (started); a draft has nothing to rename, pin or archive yet. */
export function openStartedThread(): Thread | null {
  const { activeThreadId, threads } = useAppStore.getState()
  const thread = activeThreadId ? threads.find((candidate) => candidate.id === activeThreadId) : undefined
  return thread && isThreadStarted(thread) ? thread : null
}

/** Pins the open thread, or unpins it when it is pinned. */
export async function togglePinOpenThread(): Promise<void> {
  const thread = openStartedThread()
  if (!thread) return
  await window.mousse.threads.pin(thread.id, !thread.pinnedAt)
}

/**
 * Show in sidebar: a thread one of the owner's bots keeps out of the sidebar (`Thread.hidden`) is listed there again
 * (`hidden: true` hides it again). A failure shows as a toast with Retry. Resolves to whether it went through.
 */
export function setThreadHidden(threadId: string, hidden: boolean): Promise<boolean> {
  return runWithToast(hidden ? 'hide the thread' : 'show the thread in the sidebar', async () => {
    const result = await window.mousse.platformRequest.request<{ thread?: Thread }>('threads.setHidden', { threadId, hidden })
    // At once, before the list's push arrives.
    if (result?.thread) useAppStore.getState().upsertThread(result.thread)
  }, { retry: true })
}

/**
 * Hide bot threads, Hide all bot threads: takes threads the owner's bots started out of the sidebar at once. Each bot's
 * chat still lists them, with Show in sidebar. A failure shows as one toast with Retry. Resolves to whether all went through.
 */
export function hideThreads(threadIds: readonly string[]): Promise<boolean> {
  return runWithToast(threadIds.length === 1 ? 'hide the thread' : 'hide the threads', async () => {
    const results = await Promise.allSettled(threadIds.map((threadId) =>
      window.mousse.platformRequest.request<{ thread?: Thread }>('threads.setHidden', { threadId, hidden: true })))
    const store = useAppStore.getState()
    for (const result of results) if (result.status === 'fulfilled' && result.value?.thread) store.upsertThread(result.value.thread)
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failed) throw failed.reason
  }, { retry: true })
}

/** Archives the open thread, and opens the next one in its project (see `archiveThread`). */
export async function archiveOpenThread(): Promise<void> {
  const thread = openStartedThread()
  if (!thread || thread.archivedAt) return
  await archiveThread(thread.id)
}

/** How long a confirmed archive is still shown from here when the thread's update has not arrived. */
const ARCHIVE_UPDATE_WAIT_MS = 3000

/** The service refused an archive that would stop what the thread still runs (`thread_busy`): `blockers` is what. */
export class ThreadBusyError extends Error {
  readonly code = 'thread_busy'
  constructor(message: string, readonly blockers: ArchiveBlocker[]) {
    super(message)
    this.name = 'ThreadBusyError'
  }
}

/**
 * Whether the thread shows something an Archive would stop (it works, waits, asks, is paused, or its agent's archive
 * was kept), so the service may refuse to archive it (`thread_busy`).
 */
function mayRefuseArchive(threadId: string): boolean {
  const { threads, threadActivity } = useAppStore.getState()
  if (threads.find((thread) => thread.id === threadId)?.archiveKept) return true
  const activity = rollUpActivities(threads, threadActivity)[threadId] ?? threadActivity[threadId]
  return activity !== undefined && activity !== 'idle' && activity !== 'completed'
}

/**
 * Archives (or unarchives) a thread through the service, and shows it so in the sidebar from the call on
 * (`markPendingArchive`): its row starts to move at once. A failure throws, and the row moves back. An archive that
 * would stop what the thread still runs throws `ThreadBusyError`, unless `force` (Stop and archive); a thread that
 * shows it may be refused so moves only once the service took the archive, so a refused one never moves.
 */
export async function setThreadArchived(threadId: string, archived: boolean, options: { force?: boolean } = {}): Promise<void> {
  const early = archived && !options.force && mayRefuseArchive(threadId) ? undefined : markPendingArchive(threadId, archived)
  try {
    const result = options.force ? await window.mousse.threads.archive(threadId, archived, { force: true }) : await window.mousse.threads.archive(threadId, archived)
    if (isArchiveRefusal(result)) throw new ThreadBusyError(result.message, result.blockers)
  } catch (error) {
    early?.()
    throw error
  }
  const release = early ?? markPendingArchive(threadId, archived)
  // Shown from here until the thread's update arrives, so the row does not move back and forth meanwhile.
  const arrived = () => Boolean(useAppStore.getState().threads.find((thread) => thread.id === threadId)?.archivedAt) === archived
  if (arrived()) return release()
  const finish = () => {
    clearTimeout(timer)
    unsubscribe()
    release()
  }
  const timer = setTimeout(finish, ARCHIVE_UPDATE_WAIT_MS)
  const unsubscribe = useAppStore.subscribe(() => { if (arrived()) finish() })
}

/**
 * Dismisses the notice of an archive the thread's agent asked for that was kept (`Thread.archiveKept`): the computer
 * that runs the thread forgets it, and the row and the composer stop saying it.
 */
export async function dismissArchiveKept(threadId: string): Promise<void> {
  const result = await window.mousse.platformRequest.request<{ thread?: Thread }>('threads.dismissArchiveKept', { threadId })
  // At once, before the list's push arrives.
  if (result?.thread) useAppStore.getState().upsertThread(result.thread)
}

/** The toast of an Archive the service refused because the thread still runs something: what, and Stop and archive. */
export function showArchiveBusyToast(threadId: string, blockers: readonly ArchiveBlocker[]): void {
  showToast({
    // One per thread: pressing Archive again replaces it.
    key: `archive-busy:${threadId}`,
    tone: 'attention',
    title: 'Not archived: still running',
    items: archiveBlockerItems(blockers),
    action: { label: 'Stop and archive', run: () => void runWithToast('archive', () => archiveThread(threadId, { force: true }), { retry: true }) }
  })
}

/**
 * Archives a thread. When it is the thread open in the pane (or the parent of the open subagent thread), the pane then
 * opens the next thread in its project, or the one before it when it was the last; a project's only thread stays
 * open. A failed archive throws and changes nothing. An archive that would stop what the thread still runs changes
 * nothing either: a toast says what, with Stop and archive, which archives with `force` (it stops all of it). The
 * sidebar's rows start to move at the call (`setThreadArchived`); an archive from anywhere else moves them when its
 * update arrives (`useArchiveMoves`).
 */
export async function archiveThread(threadId: string, options: { force?: boolean } = {}): Promise<void> {
  const { projects, threads, activeThreadId } = useAppStore.getState()
  const openRow = activeThreadId ? (openSubagentParentRow(activeThreadId, threads) ?? activeThreadId) : null
  const next = openRow === threadId ? threadAfterArchive({ projects, threads, threadId }) : null
  try {
    await setThreadArchived(threadId, true, options)
  } catch (error) {
    if (!(error instanceof ThreadBusyError)) throw error
    showArchiveBusyToast(threadId, error.blockers)
    return
  }
  // Only when the person has not moved on to another thread in the meantime.
  const now = useAppStore.getState().activeThreadId
  const stillOpen = now ? (openSubagentParentRow(now, useAppStore.getState().threads) ?? now) === threadId : false
  if (next && stillOpen) await selectThread(next)
}

/**
 * Starts a thread from a pull request, opens it, and puts the pull request's title, description and review comments in
 * its composer for the person to send or edit. The daemon has already created the worktree at the pull request's head.
 */
export async function openThreadFromPullRequest(input: StartPullRequestThreadInput): Promise<void> {
  const store = useAppStore.getState()
  const result = await window.mousse.pullRequests.startThread(input)
  // The daemon's threads:updated broadcast can arrive after the thread is selected.
  store.upsertThread(result.thread)
  store.setComposerDraft(result.thread.id, result.seed)
  await selectThread(result.thread.id)
}

/** Moves to the next (1) or previous (-1) thread in the sidebar's order, wrapping at the ends. */
export async function selectAdjacentThread(direction: 1 | -1): Promise<void> {
  const { projects, threads, threadsSidebarView, lastThreadListView, threadFeedOrder, activeThreadId } = useAppStore.getState()
  // The sidebar on Chats (looked at from a thread, or with a bot open) goes in the order of the thread list used last.
  const view = threadsSidebarView === 'chats' ? lastThreadListView : threadsSidebarView
  const ids = orderedThreadIds({ projects, threads, view, arranged: threadFeedOrder })
  if (ids.length === 0) return
  // A subagent thread has no row of its own; its parent's row is the one that is highlighted.
  const current = activeThreadId ? (openSubagentParentRow(activeThreadId, threads) ?? activeThreadId) : null
  const index = current ? ids.indexOf(current) : -1
  const next = index === -1
    ? (direction === 1 ? 0 : ids.length - 1)
    : (index + direction + ids.length) % ids.length
  if (ids[next] === current) return
  await selectThread(ids[next]!)
}
